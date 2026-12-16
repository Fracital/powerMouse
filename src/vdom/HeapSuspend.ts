/**
 * AST Scope-Lifting, 2-Pass Cyclic Heap Graph Suspension, and Client Heap
 * Resurrection (`src/vdom/HeapSuspend.ts`).
 *
 * Enables real Edge SSR + Resumable Hydration:
 * 1. `liftScopesForSuspend(source, scriptId)` rewrites guest scripts using the
 *    Rust/OXC `js2wasm.wasm` AST pass so lexical variables live in explicit
 *    heap `ScopeFrame` objects (`{ __stomp_scope__: 1, $parent: parentScope, ...vars }`)
 *    and closures register into a deterministic function table
 *    (`__stomp_fn_table__`) tagged with `[SYM_CLOSURE] = { fnId, scope, boundThis }`.
 * 2. `suspendHeap(options)` performs a 2-pass object-ID graph walk over user
 *    globals, ScopeFrames, closures (including `BytecodeEngine` upvalue
 *    closures), DOM node references (`{ $tag: 'dom', id }`), DOM event listener
 *    tables, pending timers, cyclic Objects/Arrays, Map, Set, Date, RegExp,
 *    URL, TypedArray/ArrayBuffer, and Error.
 * 3. `resumeHeap(options)` performs a 2-pass resurrection into a fresh client
 *    realm without re-running boot scripts, restoring exact closure state,
 *    DOM node references, event listeners, and pending timers.
 */

import { liftScopesWithRust } from './js2wasmLoader';
import {
	VirtualDocument,
	VirtualElement,
	VirtualNode,
	type VirtualEventListener,
} from './VirtualDOM';

export const SYM_CLOSURE = Symbol.for('stomp.closure');
export const STOMP_FN_TABLE_KEY = '__stomp_fn_table__';
export const STOMP_FN_SOURCES_KEY = '__stomp_fn_sources__';
export const STOMP_MAKE_CLOSURE_KEY = '__stomp_make_closure__';
export const STOMP_REGISTER_FN_KEY = '__stomp_register_fn__';
export const STOMP_CLOSURE_META_KEY = '__stomp_closure__';
export const STOMP_SCOPE_TAG_KEY = '__stomp_scope__';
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
	| { k: 'obj'; props: Array<[string, HeapValue]>; isScope?: boolean }
	| { k: 'arr'; items: HeapValue[] }
	| { k: 'map'; entries: Array<[HeapValue, HeapValue]> }
	| { k: 'set'; values: HeapValue[] }
	| { k: 'date'; ms: number }
	| { k: 'regexp'; source: string; flags: string }
	| { k: 'url'; href: string }
	| { k: 'err'; name: string; message: string; stack?: string }
	| { k: 'buf'; b64: string }
	| { k: 'ta'; ctor: string; b64: string }
	| {
			k: 'closure';
			fnId: string;
			scope: HeapValue;
			boundThis?: HeapValue;
			name?: string;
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
}

const INTERNAL_GLOBAL_KEYS = new Set([
	STOMP_FN_TABLE_KEY,
	STOMP_FN_SOURCES_KEY,
	STOMP_MAKE_CLOSURE_KEY,
	STOMP_REGISTER_FN_KEY,
	STOMP_CLOSURE_META_KEY,
	STOMP_SCOPE_TAG_KEY,
	'__stomp_env__',
	'__stomp_exports__',
]);

const TYPED_ARRAY_CTORS = [
	'Int8Array',
	'Uint8Array',
	'Uint8ClampedArray',
	'Int16Array',
	'Uint16Array',
	'Int32Array',
	'Uint32Array',
	'Float32Array',
	'Float64Array',
	'BigInt64Array',
	'BigUint64Array',
] as const;

function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.byteLength; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return globalThis.btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
	const binary = globalThis.atob(b64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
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
 * heap ScopeFrame objects (`{ __stomp_scope__: 1, $parent: parentScope, ... }`) and
 * lowers every function/arrow expression into a deterministic registered
 * factory (`__stomp_register_fn__`) + closure wrapper (`__stomp_make_closure__`).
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
		maxObjects = 4096,
	} = options;

	const objects: HeapObjectRecord[] = [];
	const seen = new Map<object, number>();
	const referencedFnIds = new Set<string>();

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
					...(meta.name ? { name: meta.name } : {}),
				};
				objects.push(rec);
				referencedFnIds.add(meta.fnId);
				rec.scope = encodeValue(meta.scope);
				if (meta.boundThis !== undefined) {
					rec.boundThis = encodeValue(meta.boundThis);
				}
				return { $tag: 'ref', id };
			}
			const bcMeta = getBytecodeClosureMeta(val);
			if (bcMeta) {
				const id = objects.length;
				seen.set(objRef, id);
				const rec: HeapObjectRecord = {
					k: 'bc_closure',
					protoId: bcMeta.protoId,
					upvalues: [],
				};
				objects.push(rec);
				rec.upvalues = bcMeta.upvalues.map((u) => encodeValue(u));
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
			objects.push({ k: 'regexp', source: re.source, flags: re.flags });
			return { $tag: 'ref', id };
		}
		if (val instanceof URL || tag === '[object URL]') {
			const id = objects.length;
			seen.set(objRef, id);
			objects.push({ k: 'url', href: String((val as URL).href) });
			return { $tag: 'ref', id };
		}
		if (val instanceof Error || tag === '[object Error]') {
			const id = objects.length;
			seen.set(objRef, id);
			const err = val as Error;
			objects.push({
				k: 'err',
				name: String(err.name),
				message: String(err.message),
				...(typeof err.stack === 'string' ? { stack: err.stack } : {}),
			});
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
		const rec: HeapObjectRecord = {
			k: 'obj',
			props: [],
			...(isScope ? { isScope: true } : {}),
		};
		objects.push(rec);
		let keys: string[];
		try {
			keys = Object.keys(rawObj);
		} catch {
			keys = [];
		}
		for (const k of keys) {
			let propVal: unknown;
			try {
				propVal = rawObj[k];
			} catch {
				continue;
			}
			rec.props.push([k, encodeValue(propVal)]);
		}
		return { $tag: 'ref', id };
	};

	// 1. Capture user-defined global properties on `window` / `globalThis`.
	const globals: Record<string, HeapValue> = {};
	for (const key of Object.keys(globalObject)) {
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

	// 2. Capture all serializable DOM event listeners on every VirtualNode (and document).
	const domListeners: SerializedDomListener[] = [];
	const collectListenersFrom = (
		target: { _getEventListeners?: VirtualDocument['_getEventListeners'] },
		nodeId: number,
	): void => {
		if (typeof target._getEventListeners !== 'function') return;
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
	};

	collectListenersFrom(doc, 0);
	const walkDom = (node: VirtualNode): void => {
		if (node.nodeId > 0) {
			collectListenersFrom(node, node.nodeId);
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
			const elapsed = Math.max(0, now - t.scheduledAt);
			const remainingMs = Math.max(0, Math.round(t.delayMs - elapsed));
			timers.push({
				kind: t.kind,
				delayMs: t.delayMs,
				remainingMs,
				callback: encodedCb,
				args: t.args.map((a) => encodeValue(a)),
			});
		}
	}

	// 4. Collect transitive `fnSources` referenced by any serialized closure (including nested closures created later).
	const fnSources: Record<string, string> = {};
	const fnQueue = Array.from(referencedFnIds);
	const visitedFnIds = new Set<string>();
	const fnIdRefRe = /__stomp_make_closure__\("([^"]+)"/g;
	while (fnQueue.length > 0) {
		const fnId = fnQueue.pop()!;
		if (visitedFnIds.has(fnId)) continue;
		visitedFnIds.add(fnId);
		const src = fnSourcesTable[fnId];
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

	return {
		version: 1,
		objects,
		globals,
		fnSources,
		domListeners,
		timers,
	};
}

// ---------------------------------------------------------------------------
// 2-Pass Client Heap Resurrection (`resumeHeap`)
// ---------------------------------------------------------------------------

/**
 * Stamp `data-stomp-ssr-node="<nodeId>"` onto every element in `doc` so client
 * resurrection can map serialized `{ $tag: 'dom', id }` references back to the
 * exact live `VirtualElement` instances after parsing the SSR HTML snapshot.
 */
export function stampSsrNodeIds(doc: VirtualDocument): number {
	let count = 0;
	const walk = (node: VirtualNode): void => {
		if (node instanceof VirtualElement && node.nodeId > 0) {
			node.setAttribute(SSR_NODE_ID_ATTR, String(node.nodeId));
			count += 1;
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
 * scanning `data-stomp-ssr-node` attributes in the parsed client document.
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
 * - Registers serialized `fnSources` into `__stomp_fn_table__` in the client realm.
 * - Pass 1: allocates all object/array/Map/Set/ScopeFrame/TypedArray/Date/RegExp
 *   shells and resolves `{ $tag: 'dom', id }` to live `VirtualElement`s.
 * - Pass 2: wires cyclic references, instantiates closures bound to their
 *   resurrected `ScopeFrame`, populates user globals, re-attaches all DOM event
 *   listeners, and re-arms pending timers with remaining ms.
 */
export function resumeHeap(options: ResumeHeapOptions): ResumeHeapResult {
	const {
		globalObject,
		document: doc,
		evalInRealm,
		heap,
		scheduleTimer,
	} = options;

	installHeapSuspendRuntime(globalObject, evalInRealm);

	// Register every serialized function factory inside the client realm.
	let registeredFunctions = 0;
	for (const [fnId, src] of Object.entries(heap.fnSources)) {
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

	const ssrNodeMap = buildSsrNodeMap(doc);
	const makeClosure = globalObject[STOMP_MAKE_CLOSURE_KEY] as (
		fnId: string,
		scope: Record<string, unknown> | null,
		boundThis?: unknown,
		name?: string,
	) => (...args: unknown[]) => unknown;

	const shells = new Array<unknown>(heap.objects.length);

	// Pass 1: Allocate all non-closure shells first so ScopeFrame objects exist
	// before closures capture them.
	for (let i = 0; i < heap.objects.length; i++) {
		const rec = heap.objects[i];
		switch (rec.k) {
			case 'obj':
				shells[i] = {};
				break;
			case 'arr':
				shells[i] = [];
				break;
			case 'map':
				shells[i] = new Map();
				break;
			case 'set':
				shells[i] = new Set();
				break;
			case 'date':
				shells[i] = new Date(rec.ms);
				break;
			case 'regexp':
				shells[i] = new RegExp(rec.source, rec.flags);
				break;
			case 'url':
				try {
					shells[i] = new URL(rec.href);
				} catch {
					shells[i] = rec.href;
				}
				break;
			case 'err': {
				const err = new Error(rec.message);
				err.name = rec.name;
				if (rec.stack) err.stack = rec.stack;
				shells[i] = err;
				break;
			}
			case 'buf': {
				const bytes = base64ToBytes(rec.b64);
				const buf = new ArrayBuffer(bytes.byteLength);
				new Uint8Array(buf).set(bytes);
				shells[i] = buf;
				break;
			}
			case 'ta': {
				const bytes = base64ToBytes(rec.b64);
				const buf = new ArrayBuffer(bytes.byteLength);
				new Uint8Array(buf).set(bytes);
				const ctorName = TYPED_ARRAY_CTORS.includes(
					rec.ctor as (typeof TYPED_ARRAY_CTORS)[number],
				)
					? rec.ctor
					: 'Uint8Array';
				const Ctor = (
					globalThis as unknown as Record<
						string,
						new (b: ArrayBuffer) => ArrayBufferView
					>
				)[ctorName];
				shells[i] =
					typeof Ctor === 'function' ? new Ctor(buf) : new Uint8Array(buf);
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
				return BigInt(val.v);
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
			const upvalues = rec.upvalues.map((u) => resolveValue(u));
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

	// Pass 2: Populate properties, array items, Map entries, Set values (wires all cycles!).
	for (let i = 0; i < heap.objects.length; i++) {
		const rec = heap.objects[i];
		switch (rec.k) {
			case 'obj': {
				const target = shells[i] as Record<string, unknown>;
				for (const [k, v] of rec.props) {
					target[k] = resolveValue(v);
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
	for (const [k, v] of Object.entries(heap.globals)) {
		try {
			globalObject[k] = resolveValue(v);
			resurrectedGlobals += 1;
		} catch {
			// Skip read-only globals.
		}
	}

	// Re-attach all serialized DOM event listeners to their exact live VirtualNodes.
	let resurrectedListeners = 0;
	for (const entry of heap.domListeners) {
		const listener = resolveValue(entry.listener);
		if (typeof listener !== 'function') continue;
		const target =
			entry.nodeId === 0 ? doc : (ssrNodeMap.get(entry.nodeId) ?? null);
		if (!target) continue;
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
		const args = timer.args.map((a) => resolveValue(a));
		const delay = Math.max(0, timer.remainingMs);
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
