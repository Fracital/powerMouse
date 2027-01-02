/**
 * AST Scope-Lifting, 2-Pass Cyclic Heap Graph Suspension, and Client Heap
 * Resurrection (`src/vdom/HeapSuspend.ts`).
 *
 * Enables real Edge SSR + Resumable Hydration:
 * 1. `liftScopesForSuspend(source, scriptId)` rewrites guest scripts using the
 *    Rust/OXC `js2wasm.wasm` AST pass so lexical variables live in explicit
 *    heap `ScopeFrame` objects (`{ __vdom_scope__: 1, $parent: parentScope, ...vars }`)
 *    and closures register into a deterministic function table
 *    (`__vdom_fn_table__`) tagged with `[SYM_CLOSURE] = { fnId, scope, boundThis }`.
 * 2. `suspendHeap(options)` performs a 2-pass object-ID graph walk over user
 *    globals, ScopeFrames, closures (including `BytecodeEngine` upvalue
 *    closures), DOM node references (`{ $tag: 'dom', id }`), DOM event listener
 *    tables, pending timers, cyclic Objects/Arrays, Map, Set, Date, RegExp,
 *    URL, TypedArray/ArrayBuffer, and Error.
 * 3. `resumeHeap(options)` performs a 2-pass resurrection into a fresh client
 *    realm without re-running boot scripts, restoring exact closure state,
 *    DOM node references, event listeners, and pending timers.
 */

import { decodeBase64, encodeBase64 } from '../base64';
import { liftScopesWithRust } from './js2wasmLoader';

const EMPTY_ARGS: unknown[] = [];
import {
	VirtualDocument,
	VirtualElement,
	VirtualNode,
	type VirtualEventListener,
} from './VirtualDOM';

export const SYM_CLOSURE = Symbol.for('stomp.closure');
export const STOMP_FN_TABLE_KEY = '__vdom_fn_table__';
export const STOMP_FN_SOURCES_KEY = '__stomp_fn_sources__';
export const STOMP_MAKE_CLOSURE_KEY = '__vdom_make_closure__';
export const STOMP_REGISTER_FN_KEY = '__vdom_register_fn__';
export const STOMP_CLOSURE_META_KEY = '__stomp_closure__';
export const STOMP_SCOPE_TAG_KEY = '__vdom_scope__';
export const SSR_NODE_ID_ATTR = 'data-stomp-ssr-node';

export interface ClosureMeta {
	fnId: string;
	scope: Record<string, unknown> | null;
	boundThis?: unknown;
	name?: string;
}

export interface LiftScopesResult {
	code: string;
	lifted: boolean;
	fnIds: string[];
	reason?: string;
}

export type HeapValue =
	| null
	| boolean
	| number
	| string
	| { $tag: 'undef' }
	| { $tag: 'num'; v: 'NaN' | 'Infinity' | '-Infinity' | '-0' }
	| { $tag: 'bigint'; v: string }
	| { $tag: 'sym'; key?: string }
	| { $tag: 'dom'; id: number }
	| { $tag: 'doc' }
	| { $tag: 'win' }
	| { $tag: 'ref'; id: number };

export type HeapObjectRecord =
	| {
			k: 'obj';
			props: Array<[string, HeapValue]>;
			isScope?: boolean;
			nullProto?: boolean;
			protoName?: string;
			protoRef?: HeapValue;
	  }
	| { k: 'arr'; items: HeapValue[] }
	| { k: 'map'; entries: Array<[HeapValue, HeapValue]> }
	| { k: 'set'; values: HeapValue[] }
	| { k: 'date'; ms: number | null }
	| { k: 'regexp'; source: string; flags: string; lastIndex?: number }
	| { k: 'url'; href: string }
	| { k: 'usp'; search: string }
	| { k: 'err'; name: string; message: string; stack?: string }
	| { k: 'buf'; b64: string }
	| { k: 'dv'; b64: string; byteOffset: number; byteLength: number }
	| { k: 'ta'; ctor: string; b64: string }
	| {
			k: 'closure';
			fnId: string;
			scope: HeapValue;
			boundThis?: HeapValue;
			name?: string;
			fnProto?: HeapValue;
	  }
	| {
			k: 'bc_closure';
			protoId: string;
			upvalues: HeapValue[];
	  };

export interface SerializedDomListener {
	/** Positive VirtualNode.nodeId, `0` for `document`, `-1` for `window`. */
	nodeId: number;
	type: string;
	listener: HeapValue;
	capture: boolean;
	once: boolean;
	passive: boolean;
	/** True when captured from an IDL `on*` `_eventHandlers` slot rather than `addEventListener`. */
	isHandler?: boolean;
}

export interface SerializedHeapTimer {
	kind: 'timeout' | 'interval';
	delayMs: number;
	remainingMs: number;
	callback: HeapValue;
	args: HeapValue[];
}

export interface SerializedHeapSnapshot {
	version: 1;
	objects: HeapObjectRecord[];
	globals: Record<string, HeapValue>;
	fnSources: Record<string, string>;
	domListeners: SerializedDomListener[];
	timers: SerializedHeapTimer[];
	truncated?: boolean;
	readyEventsFired?: {
		domContentLoaded: boolean;
		load: boolean;
	};
}

export interface TrackedTimerRecord {
	id: unknown;
	kind: 'timeout' | 'interval';
	delayMs: number;
	scheduledAt: number;
	callback: unknown;
	args: unknown[];
}

export interface SuspendHeapOptions {
	globalObject: Record<string, unknown>;
	document: VirtualDocument;
	baselineGlobalKeys: ReadonlySet<string>;
	pendingTimers?: readonly TrackedTimerRecord[];
	now?: number;
	maxObjects?: number;
}

export interface ResumeHeapOptions {
	globalObject: Record<string, unknown>;
	document: VirtualDocument;
	evalInRealm: (code: string, filename?: string) => unknown;
	heap: SerializedHeapSnapshot;
	scheduleTimer?: (
		kind: 'timeout' | 'interval',
		delayMs: number,
		callback: (...args: unknown[]) => void,
		args: unknown[],
	) => void;
}

export interface ResumeHeapResult {
	resurrectedObjects: number;
	resurrectedGlobals: number;
	resurrectedListeners: number;
	resurrectedTimers: number;
	registeredFunctions: number;
	truncated?: boolean;
}

const INTERNAL_GLOBAL_KEYS = new Set([
	STOMP_FN_TABLE_KEY,
	STOMP_FN_SOURCES_KEY,
	STOMP_MAKE_CLOSURE_KEY,
	STOMP_REGISTER_FN_KEY,
	STOMP_CLOSURE_META_KEY,
	STOMP_SCOPE_TAG_KEY,
	'__vdom_env__',
	'__stomp_exports__',
	'__stomp_intrinsics__',
]);

function isErrorSubclassName(name: string): boolean {
	return (
		name === 'Error' ||
		name === 'TypeError' ||
		name === 'RangeError' ||
		name === 'ReferenceError' ||
		name === 'SyntaxError' ||
		name === 'URIError' ||
		name === 'EvalError' ||
		name === 'AggregateError'
	);
}

function isTypedArrayCtor(name: string): boolean {
	switch (name) {
		case 'Int8Array':
		case 'Uint8Array':
		case 'Uint8ClampedArray':
		case 'Int16Array':
		case 'Uint16Array':
		case 'Int32Array':
		case 'Uint32Array':
		case 'Float32Array':
		case 'Float64Array':
		case 'BigInt64Array':
		case 'BigUint64Array':
			return true;
		default:
			return false;
	}
}

function bytesToBase64(bytes: Uint8Array): string {
	return encodeBase64(bytes);
}

function base64ToBytes(b64: string): Uint8Array {
	return decodeBase64(b64);
}

/**
 * Install the deterministic function table and closure factory helpers into a
 * guest realm's `globalThis`. Safe to call multiple times (idempotent).
 */
export function installHeapSuspendRuntime(
	globalObj: Record<string, unknown>,
	evalInRealm?: (code: string, filename?: string) => unknown,
): void {
	if (typeof globalObj[STOMP_MAKE_CLOSURE_KEY] === 'function') {
		return;
	}
	if (evalInRealm) {
		evalInRealm(
			`(function(g) {
				const SYM = Symbol.for('stomp.closure');
				if (!g.${STOMP_FN_TABLE_KEY}) g.${STOMP_FN_TABLE_KEY} = Object.create(null);
				if (!g.${STOMP_FN_SOURCES_KEY}) g.${STOMP_FN_SOURCES_KEY} = Object.create(null);
				g.${STOMP_REGISTER_FN_KEY} = function(fnId, factory, src) {
					g.${STOMP_FN_TABLE_KEY}[fnId] = factory;
					if (typeof src === 'string') g.${STOMP_FN_SOURCES_KEY}[fnId] = src;
					return factory;
				};
				g.${STOMP_MAKE_CLOSURE_KEY} = function(fnId, scope, boundThis, name) {
					const fn = function(...args) {
						const factory = g.${STOMP_FN_TABLE_KEY}[fnId];
						if (typeof factory !== 'function') {
							throw new TypeError('Missing resurrected function ' + fnId);
						}
						const self = boundThis !== undefined ? boundThis : this;
						return factory.call(self, scope, ...args);
					};
					const meta = { fnId, scope, boundThis, name: name || '' };
					try {
						Object.defineProperty(fn, SYM, { value: meta, configurable: true });
						Object.defineProperty(fn, '${STOMP_CLOSURE_META_KEY}', {
							value: meta,
							configurable: true,
							enumerable: false,
						});
						if (name) {
							Object.defineProperty(fn, 'name', { value: name, configurable: true });
						}
					} catch {}
					return fn;
				};
			})(globalThis);`,
			'stomp-heap-suspend-runtime.js',
		);
		return;
	}

	const fnTable: Record<
		string,
		(
			this: unknown,
			scope: Record<string, unknown> | null,
			...args: unknown[]
		) => unknown
	> = Object.create(null);
	const fnSources: Record<string, string> = Object.create(null);

	globalObj[STOMP_FN_TABLE_KEY] = fnTable;
	globalObj[STOMP_FN_SOURCES_KEY] = fnSources;
	globalObj[STOMP_REGISTER_FN_KEY] = (
		fnId: string,
		factory: (
			this: unknown,
			scope: Record<string, unknown> | null,
			...args: unknown[]
		) => unknown,
		src?: string,
	) => {
		fnTable[fnId] = factory;
		if (typeof src === 'string') {
			fnSources[fnId] = src;
		}
		return factory;
	};
	globalObj[STOMP_MAKE_CLOSURE_KEY] = (
		fnId: string,
		scope: Record<string, unknown> | null,
		boundThis?: unknown,
		name?: string,
	) => {
		const fn = function (this: unknown, ...args: unknown[]): unknown {
			const factory = fnTable[fnId];
			if (typeof factory !== 'function') {
				throw new TypeError(`Missing resurrected function ${fnId}`);
			}
			const self = boundThis !== undefined ? boundThis : this;
			return factory.call(self, scope, ...args);
		};
		const meta: ClosureMeta = { fnId, scope, boundThis, name: name || '' };
		Object.defineProperty(fn, SYM_CLOSURE, { value: meta, configurable: true });
		Object.defineProperty(fn, STOMP_CLOSURE_META_KEY, {
			value: meta,
			configurable: true,
			enumerable: false,
		});
		if (name) {
			try {
				Object.defineProperty(fn, 'name', { value: name, configurable: true });
			} catch {
				// Ignore non-configurable name.
			}
		}
		return fn;
	};
}

// ---------------------------------------------------------------------------
// AST Scope-Lifting Transform (`liftScopesForSuspend`)
// ---------------------------------------------------------------------------

/**
 * Rust/OXC AST-driven scope-lifting transform for guest scripts.
 *
 * Lifts lexical variables in scopes that contain nested functions into explicit
 * heap ScopeFrame objects (`{ __vdom_scope__: 1, $parent: parentScope, ... }`) and
 * lowers every function/arrow expression into a deterministic registered
 * factory (`__vdom_register_fn__`) + closure wrapper (`__vdom_make_closure__`).
 */
export function liftScopesForSuspend(
	source: string,
	scriptId: string,
): LiftScopesResult {
	return liftScopesWithRust(source, scriptId);
}

// ---------------------------------------------------------------------------
// 2-Pass Cyclic Heap Graph Serializer (`suspendHeap`)
// ---------------------------------------------------------------------------

function getClosureMeta(fn: unknown): ClosureMeta | null {
	if (typeof fn !== 'function') return null;
	const rec = fn as unknown as Record<string | symbol, unknown>;
	const meta = (rec[SYM_CLOSURE] ?? rec[STOMP_CLOSURE_META_KEY]) as
		ClosureMeta | undefined;
	if (meta && typeof meta === 'object' && typeof meta.fnId === 'string') {
		return meta;
	}
	return null;
}

function getBytecodeClosureMeta(
	fn: unknown,
): { protoId: string; upvalues: unknown[] } | null {
	if (!fn || (typeof fn !== 'function' && typeof fn !== 'object')) return null;
	const rec = fn as unknown as Record<string, unknown>;
	if (
		typeof rec.__stomp_bc_proto_id__ === 'string' &&
		Array.isArray(rec.upvalues)
	) {
		return {
			protoId: rec.__stomp_bc_proto_id__,
			upvalues: rec.upvalues,
		};
	}
	return null;
}

function getVirtualNodeId(val: unknown): number | null {
	if (!val || typeof val !== 'object') return null;
	if (val instanceof VirtualDocument) return 0;
	if (val instanceof VirtualNode) return val.nodeId;
	const rec = val as Record<string, unknown>;
	if (
		typeof rec.nodeId === 'number' &&
		typeof rec.nodeType === 'number' &&
		'ownerDocument' in rec
	) {
		return rec.nodeId;
	}
	return null;
}

function isTypedArrayView(val: unknown): val is ArrayBufferView {
	if (!ArrayBuffer.isView(val) || val instanceof DataView) return false;
	return true;
}

/**
 * Perform a 2-pass cyclic heap graph walk and serialize user globals,
 * ScopeFrames, closures, DOM node refs, DOM event listeners, and pending timers.
 */
export function suspendHeap(
	options: SuspendHeapOptions,
): SerializedHeapSnapshot {
	const {
		globalObject,
		document: doc,
		baselineGlobalKeys,
		pendingTimers = [],
		now = Date.now(),
		maxObjects = 16384,
	} = options;

	const objects: HeapObjectRecord[] = [];
	const seen = new Map<object, number>();
	const referencedFnIds = new Set<string>();
	const pendingFnProtos: Array<{
		rec: Extract<HeapObjectRecord, { k: 'closure' }>;
		proto: object;
	}> = [];
	let truncated = false;

	const guestObjProto = (
		globalObject.Object as { prototype?: object } | undefined
	)?.prototype;
	const isPlainObjectProto = (p: object): boolean => {
		if (p === Object.prototype || p === guestObjProto) return true;
		try {
			return (
				Object.getPrototypeOf(p) === null &&
				(p as { constructor?: { name?: string } }).constructor?.name ===
					'Object' &&
				typeof (p as { hasOwnProperty?: unknown }).hasOwnProperty === 'function'
			);
		} catch {
			return false;
		}
	};
	const builtinProtoMap = new Map<object, string>();
	for (const key of baselineGlobalKeys) {
		if (key === 'Object') continue;
		try {
			const ctor = globalObject[key];
			if (typeof ctor === 'function') {
				const proto = (ctor as { prototype?: unknown }).prototype;
				if (proto && typeof proto === 'object' && !builtinProtoMap.has(proto)) {
					builtinProtoMap.set(proto, key);
				}
			}
		} catch {
			// Ignore inaccessible baseline constructors.
		}
	}

	const fnSourcesTable =
		(globalObject[STOMP_FN_SOURCES_KEY] as
			Record<string, string> | undefined) ?? {};

	const encodeValue = (val: unknown): HeapValue => {
		if (val === null) return null;
		if (val === undefined) return { $tag: 'undef' };
		const t = typeof val;
		if (t === 'boolean' || t === 'string') return val as boolean | string;
		if (t === 'number') {
			const n = val as number;
			if (Number.isNaN(n)) return { $tag: 'num', v: 'NaN' };
			if (n === Infinity) return { $tag: 'num', v: 'Infinity' };
			if (n === -Infinity) return { $tag: 'num', v: '-Infinity' };
			if (Object.is(n, -0)) return { $tag: 'num', v: '-0' };
			return n;
		}
		if (t === 'bigint') {
			return { $tag: 'bigint', v: (val as bigint).toString() };
		}
		if (t === 'symbol') {
			const key = Symbol.keyFor(val as symbol);
			return key !== undefined ? { $tag: 'sym', key } : { $tag: 'undef' };
		}

		// Reference types (object or function).
		if (val === globalObject) return { $tag: 'win' };
		if (val === doc) return { $tag: 'doc' };

		const domNodeId = getVirtualNodeId(val);
		if (domNodeId !== null) {
			return domNodeId === 0 ? { $tag: 'doc' } : { $tag: 'dom', id: domNodeId };
		}

		const objRef = val as object;
		const existing = seen.get(objRef);
		if (existing !== undefined) {
			return { $tag: 'ref', id: existing };
		}
		if (objects.length >= maxObjects) {
			truncated = true;
			return { $tag: 'undef' };
		}

		// Functions: serialize lifted closures or BytecodeClosures; skip native functions.
		if (t === 'function') {
			const meta = getClosureMeta(val);
			if (meta) {
				const id = objects.length;
				seen.set(objRef, id);
				const rec: HeapObjectRecord = {
					k: 'closure',
					fnId: meta.fnId,
					scope: null,
				};
				if (meta.name) rec.name = meta.name;
				objects.push(rec);
				referencedFnIds.add(meta.fnId);
				rec.scope = encodeValue(meta.scope);
				if (meta.boundThis !== undefined) {
					rec.boundThis = encodeValue(meta.boundThis);
				}
				const fnProto = (val as { prototype?: unknown }).prototype;
				if (fnProto && typeof fnProto === 'object') {
					pendingFnProtos.push({ rec, proto: fnProto });
				}
				return { $tag: 'ref', id };
			}
			const bcMeta = getBytecodeClosureMeta(val);
			if (bcMeta) {
				const id = objects.length;
				seen.set(objRef, id);
				const rawUp = bcMeta.upvalues;
				const rec: HeapObjectRecord = {
					k: 'bc_closure',
					protoId: bcMeta.protoId,
					upvalues: EMPTY_ARGS as HeapValue[],
				};
				objects.push(rec);
				if (rawUp.length > 0) {
					const encoded = new Array<HeapValue>(rawUp.length);
					for (let i = 0; i < rawUp.length; i++)
						encoded[i] = encodeValue(rawUp[i]);
					rec.upvalues = encoded;
				}
				return { $tag: 'ref', id };
			}
			return { $tag: 'undef' };
		}

		// Cross-realm-safe built-in structured types via Object.prototype.toString.
		const tag = Object.prototype.toString.call(val);
		if (val instanceof Date || tag === '[object Date]') {
			const id = objects.length;
			seen.set(objRef, id);
			objects.push({
				k: 'date',
				ms: Date.prototype.getTime.call(val),
			});
			return { $tag: 'ref', id };
		}
		if (val instanceof RegExp || tag === '[object RegExp]') {
			const id = objects.length;
			seen.set(objRef, id);
			const re = val as RegExp;
			const lastIndex =
				typeof re.lastIndex === 'number' &&
				Number.isFinite(re.lastIndex) &&
				re.lastIndex > 0
					? re.lastIndex
					: undefined;
			objects.push(
				lastIndex !== undefined
					? { k: 'regexp', source: re.source, flags: re.flags, lastIndex }
					: { k: 'regexp', source: re.source, flags: re.flags },
			);
			return { $tag: 'ref', id };
		}
		if (val instanceof URL || tag === '[object URL]') {
			const id = objects.length;
			seen.set(objRef, id);
			objects.push({ k: 'url', href: String((val as URL).href) });
			return { $tag: 'ref', id };
		}
		if (
			val instanceof URLSearchParams ||
			tag === '[object URLSearchParams]'
		) {
			const id = objects.length;
			seen.set(objRef, id);
			objects.push({
				k: 'usp',
				search: URLSearchParams.prototype.toString.call(val),
			});
			return { $tag: 'ref', id };
		}
		if (val instanceof Error || tag === '[object Error]') {
			const id = objects.length;
			seen.set(objRef, id);
			const err = val as Error;
			const rec: Extract<HeapObjectRecord, { k: 'err' }> = {
				k: 'err',
				name: String(err.name),
				message: String(err.message),
			};
			if (typeof err.stack === 'string') rec.stack = err.stack;
			objects.push(rec);
			return { $tag: 'ref', id };
		}
		if (val instanceof ArrayBuffer || tag === '[object ArrayBuffer]') {
			const id = objects.length;
			seen.set(objRef, id);
			objects.push({
				k: 'buf',
				b64: bytesToBase64(new Uint8Array(val as ArrayBuffer)),
			});
			return { $tag: 'ref', id };
		}
		if (val instanceof DataView || tag === '[object DataView]') {
			const id = objects.length;
			seen.set(objRef, id);
			const dv = val as DataView;
			objects.push({
				k: 'dv',
				b64: bytesToBase64(new Uint8Array(dv.buffer)),
				byteOffset: dv.byteOffset,
				byteLength: dv.byteLength,
			});
			return { $tag: 'ref', id };
		}
		if (isTypedArrayView(val)) {
			const id = objects.length;
			seen.set(objRef, id);
			const ctorName =
				(val.constructor as { name?: string } | undefined)?.name ??
				'Uint8Array';
			const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
			objects.push({ k: 'ta', ctor: ctorName, b64: bytesToBase64(bytes) });
			return { $tag: 'ref', id };
		}

		// Cross-realm / same-realm Map, Set, Array, plain Object / ScopeFrame.
		if (val instanceof Map || tag === '[object Map]') {
			const id = objects.length;
			seen.set(objRef, id);
			const rec: HeapObjectRecord = { k: 'map', entries: [] };
			objects.push(rec);
			for (const [mk, mv] of (val as Map<unknown, unknown>).entries()) {
				rec.entries.push([encodeValue(mk), encodeValue(mv)]);
			}
			return { $tag: 'ref', id };
		}
		if (val instanceof Set || tag === '[object Set]') {
			const id = objects.length;
			seen.set(objRef, id);
			const rec: HeapObjectRecord = { k: 'set', values: [] };
			objects.push(rec);
			for (const sv of (val as Set<unknown>).values()) {
				rec.values.push(encodeValue(sv));
			}
			return { $tag: 'ref', id };
		}
		if (Array.isArray(val)) {
			const id = objects.length;
			seen.set(objRef, id);
			const rec: HeapObjectRecord = { k: 'arr', items: [] };
			objects.push(rec);
			for (let i = 0; i < val.length; i++) {
				rec.items.push(encodeValue(val[i]));
			}
			return { $tag: 'ref', id };
		}

		// Plain object or ScopeFrame.
		const rawObj = val as Record<string, unknown>;
		const id = objects.length;
		seen.set(objRef, id);
		const isScope = rawObj[STOMP_SCOPE_TAG_KEY] === 1;
		let objProto: object | null;
		try {
			objProto = Object.getPrototypeOf(rawObj);
		} catch {
			objProto = Object.prototype;
		}
		const isNullProto = objProto === null;
		const isDefaultPlainProto =
			objProto !== null && isPlainObjectProto(objProto);
		const builtinProtoName =
			objProto !== null && !isDefaultPlainProto
				? builtinProtoMap.get(objProto)
				: undefined;
		const rec: HeapObjectRecord = {
			k: 'obj',
			props: [],
		};
		if (isScope) rec.isScope = true;
		if (isNullProto) rec.nullProto = true;
		if (builtinProtoName) rec.protoName = builtinProtoName;
		objects.push(rec);
		if (objProto !== null && !isDefaultPlainProto && !builtinProtoName) {
			rec.protoRef = encodeValue(objProto);
		}
		try {
			for (const k in rawObj) {
				if (!Object.prototype.hasOwnProperty.call(rawObj, k)) continue;
				let propVal: unknown;
				try {
					propVal = rawObj[k];
				} catch {
					continue;
				}
				rec.props.push([k, encodeValue(propVal)]);
			}
		} catch {
			// ignore throwing proxy enumeration
		}
		return { $tag: 'ref', id };
	};

	// 1. Capture user-defined global properties on `window` / `globalThis`.
	const globals: Record<string, HeapValue> = Object.create(null);
	const hasOwn = Object.prototype.hasOwnProperty;
	for (const key in globalObject) {
		if (!hasOwn.call(globalObject, key)) continue;
		if (baselineGlobalKeys.has(key) || INTERNAL_GLOBAL_KEYS.has(key)) continue;
		let val: unknown;
		try {
			val = globalObject[key];
		} catch {
			continue;
		}
		if (
			typeof val === 'function' &&
			!getClosureMeta(val) &&
			!getBytecodeClosureMeta(val)
		) {
			continue;
		}
		globals[key] = encodeValue(val);
	}

	// 2. Capture all serializable DOM event listeners and IDL `on*` handlers on
	// window (-1), document (0), and every VirtualNode (including ShadowRoots).
	const domListeners: SerializedDomListener[] = [];
	const collectListenersFrom = (
		target: {
			_getEventListeners?: VirtualDocument['_getEventListeners'];
			_eventHandlers?: Map<string, unknown> | null;
		},
		nodeId: number,
	): void => {
		if (typeof target._getEventListeners === 'function') {
			const list = target._getEventListeners();
			for (const entry of list) {
				if (
					!getClosureMeta(entry.listener) &&
					!getBytecodeClosureMeta(entry.listener)
				) {
					continue;
				}
				const encoded = encodeValue(entry.listener);
				if (
					encoded &&
					typeof encoded === 'object' &&
					'$tag' in encoded &&
					encoded.$tag === 'ref'
				) {
					domListeners.push({
						nodeId,
						type: entry.type,
						listener: encoded,
						capture: entry.capture,
						once: entry.once,
						passive: entry.passive,
					});
				}
			}
		}
		if (target._eventHandlers instanceof Map) {
			for (const [evType, handler] of target._eventHandlers.entries()) {
				if (
					typeof handler !== 'function' ||
					(!getClosureMeta(handler) && !getBytecodeClosureMeta(handler))
				) {
					continue;
				}
				const encoded = encodeValue(handler);
				if (
					encoded &&
					typeof encoded === 'object' &&
					'$tag' in encoded &&
					encoded.$tag === 'ref'
				) {
					domListeners.push({
						nodeId,
						type: evType,
						listener: encoded,
						capture: false,
						once: false,
						passive: false,
						isHandler: true,
					});
				}
			}
		}
	};

	const windowTarget =
		(
			doc as unknown as {
				_windowEventTarget?: {
					_getEventListeners?: VirtualDocument['_getEventListeners'];
					_eventHandlers?: Map<string, unknown> | null;
				} | null;
			}
		)._windowEventTarget ??
		(typeof (globalObject as { _getEventListeners?: unknown })
			._getEventListeners === 'function'
			? (globalObject as unknown as {
					_getEventListeners?: VirtualDocument['_getEventListeners'];
					_eventHandlers?: Map<string, unknown> | null;
				})
			: null);
	if (windowTarget) {
		collectListenersFrom(windowTarget, -1);
	}
	collectListenersFrom(doc, 0);
	const walkDom = (node: VirtualNode): void => {
		if (node.nodeId > 0) {
			collectListenersFrom(node, node.nodeId);
		}
		if (node instanceof VirtualElement && node._vdomShadowRoot) {
			walkDom(node._vdomShadowRoot);
		}
		const children = node.childNodes;
		for (let i = 0; i < children.length; i++) {
			walkDom(children[i]);
		}
	};
	walkDom(doc);

	// 3. Capture pending timers with serializable closure callbacks.
	const timers: SerializedHeapTimer[] = [];
	for (const t of pendingTimers) {
		if (!getClosureMeta(t.callback) && !getBytecodeClosureMeta(t.callback)) {
			continue;
		}
		const encodedCb = encodeValue(t.callback);
		if (
			encodedCb &&
			typeof encodedCb === 'object' &&
			'$tag' in encodedCb &&
			encodedCb.$tag === 'ref'
		) {
			const rawElapsed = now - t.scheduledAt;
			const elapsed = Number.isFinite(rawElapsed) ? Math.max(0, rawElapsed) : 0;
			const rawRemaining = t.delayMs - elapsed;
			const remainingMs = Number.isFinite(rawRemaining)
				? Math.max(0, Math.round(rawRemaining))
				: 0;
			timers.push({
				kind: t.kind,
				delayMs: t.delayMs,
				remainingMs,
				callback: encodedCb,
				args:
					t.args.length > 0
						? t.args.map((a) => encodeValue(a))
						: (EMPTY_ARGS as HeapValue[]),
			});
		}
	}

	// 3b. Link closure `.prototype` objects when referenced by instances or populated.
	for (const { rec, proto } of pendingFnProtos) {
		if (seen.has(proto)) {
			rec.fnProto = encodeValue(proto);
			continue;
		}
		let hasOwnKeys = false;
		try {
			for (const k in proto) {
				if (Object.prototype.hasOwnProperty.call(proto, k)) {
					hasOwnKeys = true;
					break;
				}
			}
		} catch {
			hasOwnKeys = false;
		}
		if (hasOwnKeys) {
			rec.fnProto = encodeValue(proto);
		}
	}

	// 4. Collect transitive `fnSources` referenced by any serialized closure (including nested closures created later).
	const fnSources: Record<string, string> = Object.create(null);
	const fnQueue = Array.from(referencedFnIds);
	const visitedFnIds = new Set<string>();
	const fnIdRefRe = /__vdom_make_closure__\("([^"]+)"/g;
	while (fnQueue.length > 0) {
		const fnId = fnQueue.pop()!;
		if (visitedFnIds.has(fnId)) continue;
		visitedFnIds.add(fnId);
		const src = Object.prototype.hasOwnProperty.call(fnSourcesTable, fnId)
			? fnSourcesTable[fnId]
			: undefined;
		if (typeof src === 'string') {
			fnSources[fnId] = src;
			fnIdRefRe.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = fnIdRefRe.exec(src)) !== null) {
				if (!visitedFnIds.has(m[1])) {
					fnQueue.push(m[1]);
				}
			}
		}
	}

	const docState = doc as unknown as {
		readyState?: string;
		_ssrDomContentLoadedFired?: boolean;
		_ssrLoadFired?: boolean;
	};
	const domContentLoadedFired =
		Boolean(docState._ssrDomContentLoadedFired) ||
		docState.readyState === 'interactive' ||
		docState.readyState === 'complete';
	const loadFired =
		Boolean(docState._ssrLoadFired) || docState.readyState === 'complete';

	const snapshot: SerializedHeapSnapshot = {
		version: 1,
		objects,
		globals,
		fnSources,
		domListeners,
		timers,
	};
	if (truncated) snapshot.truncated = true;
	if (domContentLoadedFired || loadFired) {
		snapshot.readyEventsFired = {
			domContentLoaded: domContentLoadedFired,
			load: loadFired,
		};
	}
	return snapshot;
}

// ---------------------------------------------------------------------------
// 2-Pass Client Heap Resurrection (`resumeHeap`)
// ---------------------------------------------------------------------------

/**
 * Stamp `data-stomp-ssr-node="<nodeId>"` onto every element in `doc` (including
 * elements inside open/closed ShadowRoots) so client resurrection can map
 * serialized `{ $tag: 'dom', id }` references back to exact live `VirtualElement`
 * instances after parsing the SSR HTML snapshot.
 */
export function stampSsrNodeIds(doc: VirtualDocument): number {
	let count = 0;
	const walk = (node: VirtualNode): void => {
		if (node instanceof VirtualElement) {
			if (node.nodeId > 0) {
				node.setAttribute(SSR_NODE_ID_ATTR, String(node.nodeId));
				count += 1;
			}
			if (node._vdomShadowRoot) {
				walk(node._vdomShadowRoot);
			}
		}
		const children = node.childNodes;
		for (let i = 0; i < children.length; i++) {
			walk(children[i]);
		}
	};
	walk(doc);
	return count;
}

/**
 * Build a map from server `ssrNodeId` -> live client `VirtualElement` by
 * scanning `data-stomp-ssr-node` attributes in the parsed client document
 * (including open/closed ShadowRoots) and stripping the internal attribute
 * from every element once mapped.
 */
export function buildSsrNodeMap(
	doc: VirtualDocument,
): Map<number, VirtualElement> {
	const map = new Map<number, VirtualElement>();
	const walk = (node: VirtualNode): void => {
		if (node instanceof VirtualElement) {
			const raw = node.getAttribute(SSR_NODE_ID_ATTR);
			if (raw !== null) {
				const id = Number(raw);
				if (Number.isInteger(id) && id > 0) {
					map.set(id, node);
				}
				node.removeAttribute(SSR_NODE_ID_ATTR);
			}
			if (node._vdomShadowRoot) {
				walk(node._vdomShadowRoot);
			}
		}
		const children = node.childNodes;
		for (let i = 0; i < children.length; i++) {
			walk(children[i]);
		}
	};
	walk(doc);
	return map;
}

/**
 * 2-pass client heap resurrection:
 * - Registers serialized `fnSources` into `__vdom_fn_table__` in the client realm.
 * - Pass 1: allocates all object/array/Map/Set/ScopeFrame/TypedArray/Date/RegExp
 *   shells using the guest realm's intrinsics and resolves `{ $tag: 'dom', id }`
 *   to live `VirtualElement`s.
 * - Pass 2: wires cyclic references, prototypes, instantiates closures bound to
 *   their resurrected `ScopeFrame`, populates user globals, re-attaches all DOM
 *   event listeners / `on*` handlers, and re-arms pending timers with remaining ms.
 */
export function resumeHeap(options: ResumeHeapOptions): ResumeHeapResult {
	const {
		globalObject,
		document: doc,
		evalInRealm,
		heap,
		scheduleTimer,
	} = options;

	const ssrNodeMap = buildSsrNodeMap(doc);
	if (heap.truncated) {
		return {
			resurrectedObjects: 0,
			resurrectedGlobals: 0,
			resurrectedListeners: 0,
			resurrectedTimers: 0,
			registeredFunctions: 0,
			truncated: true,
		};
	}

	installHeapSuspendRuntime(globalObject, evalInRealm);

	// Register every serialized function factory inside the client realm.
	let registeredFunctions = 0;
	for (const fnId in heap.fnSources) {
		if (!Object.prototype.hasOwnProperty.call(heap.fnSources, fnId)) continue;
		const src = heap.fnSources[fnId];
		try {
			evalInRealm(
				`${STOMP_REGISTER_FN_KEY}(${JSON.stringify(fnId)}, (${src}), ${JSON.stringify(src)});`,
				`stomp-resume:${fnId}`,
			);
			registeredFunctions += 1;
		} catch {
			// Skip malformed function source rather than crashing hydration.
		}
	}

	const makeClosure = globalObject[STOMP_MAKE_CLOSURE_KEY] as (
		fnId: string,
		scope: Record<string, unknown> | null,
		boundThis?: unknown,
		name?: string,
	) => (...args: unknown[]) => unknown;

	const g = globalObject as Record<string, unknown>;
	let intr: Record<string, unknown> = g;
	try {
		evalInRealm(
			`(function(g) {
				g.__stomp_intrinsics__ = {
					Object: typeof Object === 'function' ? Object : g.Object,
					Array: typeof Array === 'function' ? Array : g.Array,
					Map: typeof Map === 'function' ? Map : g.Map,
					Set: typeof Set === 'function' ? Set : g.Set,
					Date: typeof Date === 'function' ? Date : g.Date,
					RegExp: typeof RegExp === 'function' ? RegExp : g.RegExp,
					URL: typeof URL === 'function' ? URL : g.URL,
					URLSearchParams:
						typeof URLSearchParams === 'function'
							? URLSearchParams
							: g.URLSearchParams,
					Error: typeof Error === 'function' ? Error : g.Error,
					TypeError: typeof TypeError === 'function' ? TypeError : g.TypeError,
					RangeError: typeof RangeError === 'function' ? RangeError : g.RangeError,
					ReferenceError: typeof ReferenceError === 'function' ? ReferenceError : g.ReferenceError,
					SyntaxError: typeof SyntaxError === 'function' ? SyntaxError : g.SyntaxError,
					URIError: typeof URIError === 'function' ? URIError : g.URIError,
					EvalError: typeof EvalError === 'function' ? EvalError : g.EvalError,
					AggregateError: typeof AggregateError === 'function' ? AggregateError : g.AggregateError,
					ArrayBuffer: typeof ArrayBuffer === 'function' ? ArrayBuffer : g.ArrayBuffer,
					DataView: typeof DataView === 'function' ? DataView : g.DataView,
					Int8Array: typeof Int8Array === 'function' ? Int8Array : g.Int8Array,
					Uint8Array: typeof Uint8Array === 'function' ? Uint8Array : g.Uint8Array,
					Uint8ClampedArray: typeof Uint8ClampedArray === 'function' ? Uint8ClampedArray : g.Uint8ClampedArray,
					Int16Array: typeof Int16Array === 'function' ? Int16Array : g.Int16Array,
					Uint16Array: typeof Uint16Array === 'function' ? Uint16Array : g.Uint16Array,
					Int32Array: typeof Int32Array === 'function' ? Int32Array : g.Int32Array,
					Uint32Array: typeof Uint32Array === 'function' ? Uint32Array : g.Uint32Array,
					Float32Array: typeof Float32Array === 'function' ? Float32Array : g.Float32Array,
					Float64Array: typeof Float64Array === 'function' ? Float64Array : g.Float64Array,
					BigInt64Array: typeof BigInt64Array === 'function' ? BigInt64Array : g.BigInt64Array,
					BigUint64Array: typeof BigUint64Array === 'function' ? BigUint64Array : g.BigUint64Array,
				};
			})(globalThis);`,
			'stomp-resume-intrinsics.js',
		);
		if (g.__stomp_intrinsics__ && typeof g.__stomp_intrinsics__ === 'object') {
			intr = g.__stomp_intrinsics__ as Record<string, unknown>;
		}
		delete g.__stomp_intrinsics__;
	} catch {
		// Fall back to globalObject / host intrinsics if evalInRealm fails.
	}

	const RealmObject = (
		typeof intr.Object === 'function' ? intr.Object : Object
	) as ObjectConstructor;
	const RealmArray = (
		typeof intr.Array === 'function' ? intr.Array : Array
	) as ArrayConstructor;
	const RealmMap = (
		typeof intr.Map === 'function' ? intr.Map : Map
	) as MapConstructor;
	const RealmSet = (
		typeof intr.Set === 'function' ? intr.Set : Set
	) as SetConstructor;
	const RealmDate = (
		typeof intr.Date === 'function' ? intr.Date : Date
	) as DateConstructor;
	const RealmRegExp = (
		typeof intr.RegExp === 'function' ? intr.RegExp : RegExp
	) as RegExpConstructor;
	const RealmURL = (
		typeof intr.URL === 'function' ? intr.URL : URL
	) as typeof URL;
	const RealmURLSearchParams = (
		typeof intr.URLSearchParams === 'function'
			? intr.URLSearchParams
			: URLSearchParams
	) as typeof URLSearchParams;
	const RealmError = (
		typeof intr.Error === 'function' ? intr.Error : Error
	) as ErrorConstructor;
	const RealmArrayBuffer = (
		typeof intr.ArrayBuffer === 'function' ? intr.ArrayBuffer : ArrayBuffer
	) as ArrayBufferConstructor;
	const RealmUint8Array = (
		typeof intr.Uint8Array === 'function' ? intr.Uint8Array : Uint8Array
	) as Uint8ArrayConstructor;
	const RealmDataView = (
		typeof intr.DataView === 'function' ? intr.DataView : DataView
	) as DataViewConstructor;

	const shells = new Array<unknown>(heap.objects.length);

	// Pass 1: Allocate all non-closure shells from guest intrinsics first so
	// ScopeFrame objects exist before closures capture them.
	for (let i = 0; i < heap.objects.length; i++) {
		const rec = heap.objects[i];
		switch (rec.k) {
			case 'obj': {
				const protoCtor = rec.protoName
					? (intr[rec.protoName] ?? g[rec.protoName])
					: undefined;
				if (rec.nullProto) {
					shells[i] = RealmObject.create(null);
				} else if (
					typeof protoCtor === 'function' &&
					(protoCtor as { prototype?: unknown }).prototype &&
					typeof (protoCtor as { prototype?: unknown }).prototype === 'object'
				) {
					shells[i] = RealmObject.create(
						(protoCtor as { prototype: object }).prototype,
					);
				} else {
					shells[i] = new RealmObject();
				}
				break;
			}
			case 'arr':
				shells[i] = new RealmArray();
				break;
			case 'map':
				shells[i] = new RealmMap();
				break;
			case 'set':
				shells[i] = new RealmSet();
				break;
			case 'date':
				shells[i] = new RealmDate(typeof rec.ms === 'number' ? rec.ms : NaN);
				break;
			case 'regexp':
				try {
					const re = new RealmRegExp(rec.source, rec.flags);
					if (typeof rec.lastIndex === 'number' && rec.lastIndex > 0) {
						re.lastIndex = rec.lastIndex;
					}
					shells[i] = re;
				} catch {
					shells[i] = new RealmRegExp('(?:)');
				}
				break;
			case 'url':
				try {
					shells[i] = new RealmURL(rec.href);
				} catch {
					shells[i] = rec.href;
				}
				break;
			case 'usp':
				try {
					shells[i] = new RealmURLSearchParams(rec.search);
				} catch {
					shells[i] = new RealmURLSearchParams();
				}
				break;
			case 'err': {
				const SubCtor =
					isErrorSubclassName(rec.name) && typeof intr[rec.name] === 'function'
						? (intr[rec.name] as ErrorConstructor)
						: RealmError;
				const err = new SubCtor(rec.message);
				err.name = rec.name;
				if (rec.stack) err.stack = rec.stack;
				shells[i] = err;
				break;
			}
			case 'buf': {
				const bytes = base64ToBytes(rec.b64);
				const buf = new RealmArrayBuffer(bytes.byteLength);
				new RealmUint8Array(buf).set(bytes);
				shells[i] = buf;
				break;
			}
			case 'dv': {
				const bytes = base64ToBytes(rec.b64);
				const buf = new RealmArrayBuffer(bytes.byteLength);
				new RealmUint8Array(buf).set(bytes);
				shells[i] = new RealmDataView(buf, rec.byteOffset, rec.byteLength);
				break;
			}
			case 'ta': {
				const bytes = base64ToBytes(rec.b64);
				const buf = new RealmArrayBuffer(bytes.byteLength);
				new RealmUint8Array(buf).set(bytes);
				const ctorName = isTypedArrayCtor(rec.ctor)
					? rec.ctor
					: 'Uint8Array';
				const Ctor = (
					typeof intr[ctorName] === 'function'
						? intr[ctorName]
						: (globalThis as unknown as Record<string, unknown>)[ctorName]
				) as (new (b: ArrayBuffer) => ArrayBufferView) | undefined;
				shells[i] =
					typeof Ctor === 'function' ? new Ctor(buf) : new RealmUint8Array(buf);
				break;
			}
			case 'closure':
			case 'bc_closure':
				shells[i] = undefined;
				break;
		}
	}

	const resolveValue = (val: HeapValue): unknown => {
		if (val === null || typeof val !== 'object') return val;
		switch (val.$tag) {
			case 'undef':
				return undefined;
			case 'num':
				if (val.v === 'NaN') return NaN;
				if (val.v === 'Infinity') return Infinity;
				if (val.v === '-Infinity') return -Infinity;
				return -0;
			case 'bigint':
				try {
					return BigInt(val.v);
				} catch {
					return 0n;
				}
			case 'sym':
				return val.key !== undefined ? Symbol.for(val.key) : undefined;
			case 'dom':
				return ssrNodeMap.get(val.id) ?? null;
			case 'doc':
				return doc;
			case 'win':
				return globalObject;
			case 'ref':
				return shells[val.id];
		}
	};

	// Pass 1b: Instantiate closures now that all ScopeFrame & DOM shells exist.
	for (let i = 0; i < heap.objects.length; i++) {
		const rec = heap.objects[i];
		if (rec.k === 'closure') {
			const scopeObj = resolveValue(rec.scope) as Record<
				string,
				unknown
			> | null;
			const boundThis =
				rec.boundThis !== undefined ? resolveValue(rec.boundThis) : undefined;
			shells[i] = makeClosure(rec.fnId, scopeObj, boundThis, rec.name);
		} else if (rec.k === 'bc_closure') {
			const upvalues =
				rec.upvalues.length > 0
					? rec.upvalues.map((u) => resolveValue(u))
					: EMPTY_ARGS;
			const placeholder = () => undefined;
			Object.defineProperty(placeholder, '__stomp_bc_proto_id__', {
				value: rec.protoId,
				configurable: true,
			});
			Object.defineProperty(placeholder, 'upvalues', {
				value: upvalues,
				configurable: true,
			});
			shells[i] = placeholder;
		}
	}

	// Pass 2: Populate properties, prototypes, array items, Map entries, Set values (wires all cycles!).
	for (let i = 0; i < heap.objects.length; i++) {
		const rec = heap.objects[i];
		switch (rec.k) {
			case 'obj': {
				const target = shells[i] as Record<string, unknown>;
				for (const [k, v] of rec.props) {
					const resolved = resolveValue(v);
					if (k === '__proto__') {
						RealmObject.defineProperty(target, k, {
							value: resolved,
							writable: true,
							enumerable: true,
							configurable: true,
						});
					} else {
						target[k] = resolved;
					}
				}
				if (rec.protoRef !== undefined) {
					const resolvedProto = resolveValue(rec.protoRef);
					if (resolvedProto && typeof resolvedProto === 'object') {
						try {
							RealmObject.setPrototypeOf(target, resolvedProto);
						} catch {
							// Ignore non-extensible or cyclic prototype assignment errors.
						}
					}
				}
				break;
			}
			case 'closure': {
				if (rec.fnProto !== undefined) {
					const fnTarget = shells[i] as { prototype?: unknown } | undefined;
					const resolvedProto = resolveValue(rec.fnProto);
					if (fnTarget && resolvedProto && typeof resolvedProto === 'object') {
						try {
							fnTarget.prototype = resolvedProto;
							RealmObject.defineProperty(resolvedProto, 'constructor', {
								value: fnTarget,
								configurable: true,
								writable: true,
							});
						} catch {
							// Ignore non-writable prototype or constructor.
						}
					}
				}
				break;
			}
			case 'arr': {
				const target = shells[i] as unknown[];
				for (const item of rec.items) {
					target.push(resolveValue(item));
				}
				break;
			}
			case 'map': {
				const target = shells[i] as Map<unknown, unknown>;
				for (const [mk, mv] of rec.entries) {
					target.set(resolveValue(mk), resolveValue(mv));
				}
				break;
			}
			case 'set': {
				const target = shells[i] as Set<unknown>;
				for (const sv of rec.values) {
					target.add(resolveValue(sv));
				}
				break;
			}
		}
	}

	// Hydrate user globals onto the client realm's globalThis.
	let resurrectedGlobals = 0;
	for (const k in heap.globals) {
		if (!Object.prototype.hasOwnProperty.call(heap.globals, k)) continue;
		if (k === '__proto__') continue;
		const v = heap.globals[k];
		try {
			globalObject[k] = resolveValue(v);
			resurrectedGlobals += 1;
		} catch {
			// Skip read-only globals.
		}
	}

	// Re-attach all serialized DOM event listeners and IDL handlers to their exact live targets.
	const windowTarget =
		(
			doc as unknown as {
				_windowEventTarget?: {
					addEventListener: VirtualDocument['addEventListener'];
					_setEventHandler?: (type: string, handler: unknown) => void;
				} | null;
			}
		)._windowEventTarget ??
		(typeof (globalObject as { addEventListener?: unknown })
			.addEventListener === 'function'
			? (globalObject as unknown as {
					addEventListener: VirtualDocument['addEventListener'];
					_setEventHandler?: (type: string, handler: unknown) => void;
				})
			: null);
	const readyFired = heap.readyEventsFired;
	let resurrectedListeners = 0;
	for (const entry of heap.domListeners) {
		if (
			entry.nodeId <= 0 &&
			((entry.type === 'DOMContentLoaded' && readyFired?.domContentLoaded) ||
				(entry.type === 'load' && readyFired?.load))
		) {
			continue;
		}
		const listener = resolveValue(entry.listener);
		if (typeof listener !== 'function') continue;
		const target =
			entry.nodeId === -1
				? windowTarget
				: entry.nodeId === 0
					? doc
					: (ssrNodeMap.get(entry.nodeId) ?? null);
		if (!target) continue;
		if (entry.isHandler) {
			const withSetter = target as {
				_setEventHandler?: (type: string, handler: unknown) => void;
			};
			if (typeof withSetter._setEventHandler === 'function') {
				withSetter._setEventHandler(entry.type, listener);
				resurrectedListeners += 1;
			} else if (entry.nodeId === -1) {
				try {
					globalObject[`on${entry.type}`] = listener;
					resurrectedListeners += 1;
				} catch {
					// Ignore non-writable handler slot.
				}
			}
			continue;
		}
		target.addEventListener(entry.type, listener as VirtualEventListener, {
			capture: entry.capture,
			once: entry.once,
			passive: entry.passive,
		});
		resurrectedListeners += 1;
	}

	// Re-arm all serialized pending timers with their remaining ms.
	let resurrectedTimers = 0;
	for (const timer of heap.timers) {
		const cb = resolveValue(timer.callback);
		if (typeof cb !== 'function') continue;
		const args =
			timer.args.length > 0
				? timer.args.map((a) => resolveValue(a))
				: EMPTY_ARGS;
		const delay = Number.isFinite(timer.remainingMs)
			? Math.max(0, timer.remainingMs)
			: 0;
		if (scheduleTimer) {
			scheduleTimer(timer.kind, delay, cb as (...a: unknown[]) => void, args);
		} else {
			const fnName = timer.kind === 'interval' ? 'setInterval' : 'setTimeout';
			const realmTimer = globalObject[fnName];
			if (typeof realmTimer === 'function') {
				(realmTimer as (...a: unknown[]) => unknown)(cb, delay, ...args);
			}
		}
		resurrectedTimers += 1;
	}

	return {
		resurrectedObjects: heap.objects.length,
		resurrectedGlobals,
		resurrectedListeners,
		resurrectedTimers,
		registeredFunctions,
	};
}
