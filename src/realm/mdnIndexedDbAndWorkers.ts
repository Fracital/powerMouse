// Origin-partitioned in-memory Web Platform APIs for StompRealm:
// - IndexedDB (IDBFactory, IDBDatabase, IDBObjectStore, IDBIndex,
//   IDBTransaction, IDBRequest, IDBOpenDBRequest, IDBKeyRange, IDBCursor,
//   IDBCursorWithValue, IDBVersionChangeEvent)
// - CacheStorage & Cache
// - CookieStore & CookieChangeEvent (backed by VirtualCookieJar)
// - Permissions & PermissionStatus
// - LockManager & Lock (exclusive/shared FIFO queuing)
// - Navigation & NavigationHistoryEntry
// - Worker & SharedWorker (backed by StompRealm or custom isolated executor)
//
// Zero side effects on module import.

import { fastCanonicalOrigin } from '../urlShape';
import { VirtualCookieJar, type StoredCookie } from './environment';
import { StompRealm, type StompRealmOptions } from './StompRealm';

// ---------------------------------------------------------------------------
// Shared helpers: DOMException, cloning, origin normalization, EventTarget
// ---------------------------------------------------------------------------

function isVaryWs(code: number): boolean {
	return (
		code === 32 ||
		code === 9 ||
		code === 10 ||
		code === 13 ||
		code === 12 ||
		code === 11
	);
}

function hasVaryStar(vary: string): boolean {
	const len = vary.length;
	let pos = 0;
	while (pos < len) {
		const star = vary.indexOf('*', pos);
		if (star === -1) return false;
		let l = star - 1;
		while (l >= 0) {
			const c = vary.charCodeAt(l);
			if (isVaryWs(c)) {
				l--;
				continue;
			}
			if (c > 127 && /\s/.test(vary[l])) {
				l--;
				continue;
			}
			break;
		}
		if (l < 0 || vary.charCodeAt(l) === 44) {
			let r = star + 1;
			while (r < len) {
				const c = vary.charCodeAt(r);
				if (isVaryWs(c)) {
					r++;
					continue;
				}
				if (c > 127 && /\s/.test(vary[r])) {
					r++;
					continue;
				}
				break;
			}
			if (r >= len || vary.charCodeAt(r) === 44) {
				return true;
			}
		}
		pos = star + 1;
	}
	return false;
}

const IDB_HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	IDB_HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

const utcStringCache = new Map<number, string>();
function cachedUtcString(ts: number): string {
	const sec = Math.floor(ts / 1000);
	const hit = utcStringCache.get(sec);
	if (hit !== undefined) return hit;
	const str = new Date(sec * 1000).toUTCString();
	if (utcStringCache.size >= 256) {
		const oldest = utcStringCache.keys().next().value;
		if (oldest !== undefined) utcStringCache.delete(oldest);
	}
	utcStringCache.set(sec, str);
	return str;
}

function serializeIdList(ids: readonly number[]): string {
	const n = ids.length;
	if (n === 1) return `[${ids[0]}]`;
	let out = `[${ids[0]}`;
	for (let i = 1; i < n; i++) out += `,${ids[i]}`;
	return `${out}]`;
}

function toStringArray(arr: readonly unknown[]): string[] {
	const n = arr.length;
	if (n === 0) return [];
	const out: string[] = new Array(n);
	for (let i = 0; i < n; i++) {
		const v = arr[i];
		out[i] = typeof v === 'string' ? v : String(v);
	}
	return out;
}

function createDOMException(message: string, name: string): Error {
	if (typeof DOMException === 'function') {
		return new DOMException(message, name);
	}
	const err = new Error(message);
	err.name = name;
	return err;
}

function normalizeOrigin(originOrUrl: string): string {
	const raw = String(originOrUrl || '').trim();
	if (!raw) return 'null';
	const fast = fastCanonicalOrigin(raw);
	if (fast !== null) return fast;
	if (raw.indexOf(':') === -1) return raw.toLowerCase();
	try {
		const parsed = new URL(raw);
		return parsed.origin;
	} catch {
		return raw.toLowerCase();
	}
}

function isPreservedValue(value: unknown): boolean {
	if (value === null || value === undefined || typeof value !== 'object') {
		return false;
	}
	return (
		(typeof WebAssembly !== 'undefined' &&
			typeof WebAssembly.Module === 'function' &&
			value instanceof WebAssembly.Module) ||
		(typeof Blob !== 'undefined' && value instanceof Blob) ||
		(typeof SharedArrayBuffer !== 'undefined' &&
			value instanceof SharedArrayBuffer) ||
		(typeof MessagePort !== 'undefined' && value instanceof MessagePort) ||
		value instanceof VirtualMessagePort ||
		Object.prototype.toString.call(value) === '[object OffscreenCanvas]' ||
		(typeof OffscreenCanvas !== 'undefined' &&
			value instanceof OffscreenCanvas) ||
		(ArrayBuffer.isView(value) &&
			typeof SharedArrayBuffer !== 'undefined' &&
			value.buffer instanceof SharedArrayBuffer)
	);
}

function containsPreservedValue(
	value: unknown,
	seen?: WeakSet<object>,
): boolean {
	if (value === null || value === undefined || typeof value !== 'object') {
		return false;
	}
	if (isPreservedValue(value)) return true;
	if (seen?.has(value as object)) return false;
	if (!seen) seen = new WeakSet<object>();
	seen.add(value as object);
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (i in value && containsPreservedValue(value[i], seen)) return true;
		}
		return false;
	}
	if (value instanceof Map) {
		for (const [k, v] of value.entries()) {
			if (containsPreservedValue(k, seen) || containsPreservedValue(v, seen)) {
				return true;
			}
		}
		return false;
	}
	if (value instanceof Set) {
		for (const v of value.values()) {
			if (containsPreservedValue(v, seen)) return true;
		}
		return false;
	}
	if (
		value instanceof Date ||
		value instanceof ArrayBuffer ||
		ArrayBuffer.isView(value)
	) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto === Object.prototype || proto === null) {
		const rec = value as Record<string, unknown>;
		for (const key in rec) {
			if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
			if (containsPreservedValue(rec[key], seen)) {
				return true;
			}
		}
	}
	return false;
}

const IDB_PLAIN_CLONE_FALLBACK = Symbol('idb-plain-clone-fallback');

function clonePlainIdb(
	value: unknown,
	depth: number,
	seen: Set<object> | null,
): unknown {
	if (depth > 16) return IDB_PLAIN_CLONE_FALLBACK;
	if (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		return value;
	}
	if (typeof value !== 'object') return IDB_PLAIN_CLONE_FALLBACK;
	let visited = seen;
	if (visited !== null) {
		if (visited.has(value)) return IDB_PLAIN_CLONE_FALLBACK;
		visited.add(value);
	}
	if (Array.isArray(value)) {
		const len = value.length;
		const out = new Array(len);
		for (let i = 0; i < len; i++) {
			if (!Object.prototype.hasOwnProperty.call(value, i)) {
				return IDB_PLAIN_CLONE_FALLBACK;
			}
			const elem = value[i];
			if (elem !== null && typeof elem === 'object' && visited === null) {
				visited = new Set<object>();
				visited.add(value);
			}
			const c = clonePlainIdb(elem, depth + 1, visited);
			if (c === IDB_PLAIN_CLONE_FALLBACK) return IDB_PLAIN_CLONE_FALLBACK;
			out[i] = c;
		}
		return out;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype) {
		return IDB_PLAIN_CLONE_FALLBACK;
	}
	const rec = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const k in rec) {
		if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
		const desc = Object.getOwnPropertyDescriptor(rec, k);
		if (!desc || desc.get || desc.set) return IDB_PLAIN_CLONE_FALLBACK;
		const prop = desc.value;
		if (prop !== null && typeof prop === 'object' && visited === null) {
			visited = new Set<object>();
			visited.add(value);
		}
		const c = clonePlainIdb(prop, depth + 1, visited);
		if (c === IDB_PLAIN_CLONE_FALLBACK) return IDB_PLAIN_CLONE_FALLBACK;
		if (k === '__proto__') {
			Object.defineProperty(out, k, {
				value: c,
				enumerable: true,
				configurable: true,
				writable: true,
			});
		} else {
			out[k] = c;
		}
	}
	return out;
}

function cloneValue<T>(value: T, seen?: WeakMap<object, unknown>): T {
	if (typeof value === 'function' || typeof value === 'symbol') {
		throw createDOMException(
			'Failed to execute clone: value could not be cloned.',
			'DataCloneError',
		);
	}
	if (value === null || value === undefined || typeof value !== 'object') {
		return value;
	}
	if (isPreservedValue(value)) {
		return value;
	}
	if (!seen && !containsPreservedValue(value)) {
		const fast = clonePlainIdb(value, 0, null);
		if (fast !== IDB_PLAIN_CLONE_FALLBACK) return fast as T;
	}
	if (
		!seen &&
		typeof structuredClone === 'function' &&
		!containsPreservedValue(value)
	) {
		try {
			return structuredClone(value);
		} catch (err) {
			if (
				err &&
				typeof err === 'object' &&
				(err as { name?: unknown }).name === 'DataCloneError'
			) {
				throw createDOMException(
					(err as { message?: string }).message ||
						'Failed to execute clone: value could not be cloned.',
					'DataCloneError',
				);
			}
			// Fall through to manual clone for values containing unsupported internals.
		}
	}
	const visited = seen ?? new WeakMap<object, unknown>();
	if (visited.has(value as object)) {
		return visited.get(value as object) as T;
	}
	if (value instanceof Date) {
		return new Date(value.getTime()) as unknown as T;
	}
	if (value instanceof ArrayBuffer) {
		return value.slice(0) as unknown as T;
	}
	if (ArrayBuffer.isView(value)) {
		const buf = new ArrayBuffer(value.byteLength);
		new Uint8Array(buf).set(
			value instanceof Uint8Array
				? value
				: new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
		);
		const Ctor = value.constructor as new (
			buf: ArrayBuffer,
			byteOffset?: number,
			length?: number,
		) => ArrayBufferView;
		if (value instanceof DataView) {
			return new DataView(buf) as unknown as T;
		}
		return new Ctor(buf) as unknown as T;
	}
	if (Array.isArray(value)) {
		const out: unknown[] = new Array(value.length);
		visited.set(value, out);
		for (let i = 0; i < value.length; i++) {
			if (i in value) out[i] = cloneValue(value[i], visited);
		}
		return out as unknown as T;
	}
	if (value instanceof Map) {
		const out = new Map();
		visited.set(value, out);
		for (const [k, v] of value.entries()) {
			out.set(cloneValue(k, visited), cloneValue(v, visited));
		}
		return out as unknown as T;
	}
	if (value instanceof Set) {
		const out = new Set();
		visited.set(value, out);
		for (const v of value.values()) {
			out.add(cloneValue(v, visited));
		}
		return out as unknown as T;
	}
	const out: Record<string, unknown> = {};
	visited.set(value as object, out);
	const rec = value as Record<string, unknown>;
	for (const key in rec) {
		if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
		const cloned = cloneValue(rec[key], visited);
		if (key === '__proto__') {
			Object.defineProperty(out, key, {
				value: cloned,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		} else {
			out[key] = cloned;
		}
	}
	return out as T;
}

export interface VirtualEventInit {
	bubbles?: boolean;
	cancelable?: boolean;
	composed?: boolean;
	isTrusted?: boolean;
}

export class VirtualEvent {
	readonly type: string;
	readonly bubbles: boolean;
	readonly cancelable: boolean;
	readonly composed: boolean;
	readonly isTrusted: boolean;
	target: unknown = null;
	currentTarget: unknown = null;
	defaultPrevented = false;
	cancelBubble = false;
	/** @internal */
	_stopImmediatePropagation = false;
	readonly timeStamp: number;

	constructor(type: string, init?: VirtualEventInit) {
		this.type = String(type);
		this.bubbles = Boolean(init?.bubbles);
		this.cancelable = Boolean(init?.cancelable);
		this.composed = Boolean(init?.composed);
		this.isTrusted = Boolean(init?.isTrusted);
		this.timeStamp = Date.now();
	}

	preventDefault(): void {
		if (this.cancelable) {
			this.defaultPrevented = true;
		}
	}

	stopPropagation(): void {
		this.cancelBubble = true;
	}

	stopImmediatePropagation(): void {
		this.cancelBubble = true;
		this._stopImmediatePropagation = true;
	}
}

export type VirtualEventListener =
	((event: any) => void) | { handleEvent(event: any): void };

interface StoredListener {
	listener: VirtualEventListener;
	once: boolean;
}

// Stored in a WeakMap instead of a `#listeners` private field so minified
// subclasses (`VirtualWorker`, `VirtualMessagePort`, `VirtualIDBRequest`, etc.)
// cannot collide on `#e` in engines that key private fields by literal `#name`.
const VIRTUAL_EVENT_LISTENERS = new WeakMap<
	VirtualEventTarget,
	Map<string, StoredListener[]>
>();

function getVirtualEventListeners(
	target: VirtualEventTarget,
): Map<string, StoredListener[]> {
	let map = VIRTUAL_EVENT_LISTENERS.get(target);
	if (!map) {
		map = new Map<string, StoredListener[]>();
		VIRTUAL_EVENT_LISTENERS.set(target, map);
	}
	return map;
}

export class VirtualEventTarget {
	addEventListener(
		type: string,
		listener: VirtualEventListener | null,
		options?:
			boolean | { once?: boolean; capture?: boolean; signal?: AbortSignal },
	): void {
		if (!listener) return;
		const signal =
			typeof options === 'object' && options !== null
				? options.signal
				: undefined;
		if (signal?.aborted) return;
		const key = String(type);
		const listeners = getVirtualEventListeners(this);
		const list = listeners.get(key) ?? [];
		if (list.some((item) => item.listener === listener)) return;
		const once =
			typeof options === 'object' && options !== null
				? Boolean(options.once)
				: false;
		list.push({ listener, once });
		listeners.set(key, list);
		if (signal) {
			signal.addEventListener(
				'abort',
				() => {
					this.removeEventListener(key, listener);
				},
				{ once: true },
			);
		}
	}

	removeEventListener(
		type: string,
		listener: VirtualEventListener | null,
	): void {
		if (!listener) return;
		const key = String(type);
		const listeners = VIRTUAL_EVENT_LISTENERS.get(this);
		if (!listeners) return;
		const list = listeners.get(key);
		if (!list) return;
		const next = list.filter((item) => item.listener !== listener);
		if (next.length === 0) {
			listeners.delete(key);
		} else {
			listeners.set(key, next);
		}
	}

	dispatchEvent(event: VirtualEvent): boolean {
		event.target = this;
		event.currentTarget = this;
		event._stopImmediatePropagation = false;

		const handlerProp = `on${event.type}`;
		const propHandler = (this as Record<string, unknown>)[handlerProp];
		if (typeof propHandler === 'function') {
			(propHandler as (ev: VirtualEvent) => void).call(this, event);
		}

		if (!event._stopImmediatePropagation) {
			const list = VIRTUAL_EVENT_LISTENERS.get(this)?.get(event.type);
			if (list && list.length > 0) {
				const snapshot = list.slice();
				for (const entry of snapshot) {
					const current = VIRTUAL_EVENT_LISTENERS.get(this)?.get(event.type);
					if (!current || !current.includes(entry)) continue;
					if (entry.once) {
						this.removeEventListener(event.type, entry.listener);
					}
					if (typeof entry.listener === 'function') {
						entry.listener.call(this, event);
					} else if (typeof entry.listener.handleEvent === 'function') {
						entry.listener.handleEvent(event);
					}
					if (event._stopImmediatePropagation) break;
				}
			}
		}

		event._stopImmediatePropagation = false;
		return !event.defaultPrevented;
	}
}

export class VirtualDOMStringList implements Iterable<string> {
	readonly [index: number]: string;

	get [Symbol.toStringTag](): string {
		return 'DOMStringList';
	}
	readonly #items: string[];

	constructor(items: Iterable<string>) {
		const arr = Array.isArray(items) ? items.slice() : Array.from(items);
		if (arr.length > 1) {
			let sorted = true;
			for (let i = 1; i < arr.length; i++) {
				if (arr[i] < arr[i - 1]) {
					sorted = false;
					break;
				}
			}
			if (!sorted) arr.sort();
		}
		this.#items = arr;
		for (let i = 0; i < this.#items.length; i++) {
			Object.defineProperty(this, i, {
				value: this.#items[i],
				enumerable: true,
				configurable: false,
				writable: false,
			});
		}
	}

	get length(): number {
		return this.#items.length;
	}

	item(index: number): string | null {
		if (index < 0 || index >= this.#items.length) return null;
		return this.#items[index];
	}

	contains(value: string): boolean {
		return this.#items.includes(String(value));
	}

	[Symbol.iterator](): Iterator<string> {
		return this.#items[Symbol.iterator]();
	}
}

// ---------------------------------------------------------------------------
// 1. IndexedDB (origin-partitioned in-memory implementation)
// ---------------------------------------------------------------------------

const IDB_KEY_TYPE_NUMBER = 1;
const IDB_KEY_TYPE_DATE = 2;
const IDB_KEY_TYPE_STRING = 3;
const IDB_KEY_TYPE_BINARY = 4;
const IDB_KEY_TYPE_ARRAY = 5;

function getBinaryBytes(value: ArrayBuffer | ArrayBufferView): Uint8Array {
	if (value instanceof Uint8Array) {
		return value;
	}
	if (value instanceof ArrayBuffer) {
		return new Uint8Array(value);
	}
	return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function getIDBKeyType(key: unknown, seen?: Set<unknown>): number {
	if (typeof key === 'number') {
		if (Number.isNaN(key)) {
			throw createDOMException(
				'NaN is not a valid IndexedDB key.',
				'DataError',
			);
		}
		return IDB_KEY_TYPE_NUMBER;
	}
	if (key instanceof Date) {
		if (Number.isNaN(key.getTime())) {
			throw createDOMException(
				'Invalid Date is not a valid IndexedDB key.',
				'DataError',
			);
		}
		return IDB_KEY_TYPE_DATE;
	}
	if (typeof key === 'string') {
		return IDB_KEY_TYPE_STRING;
	}
	if (key instanceof ArrayBuffer || ArrayBuffer.isView(key)) {
		return IDB_KEY_TYPE_BINARY;
	}
	if (Array.isArray(key)) {
		const visited = seen ?? new Set<unknown>();
		if (visited.has(key)) {
			throw createDOMException(
				'Cyclic array is not a valid IndexedDB key.',
				'DataError',
			);
		}
		visited.add(key);
		for (let i = 0; i < key.length; i++) {
			if (!(i in key)) {
				throw createDOMException(
					'Sparse array is not a valid IndexedDB key.',
					'DataError',
				);
			}
			getIDBKeyType(key[i], visited);
		}
		visited.delete(key);
		return IDB_KEY_TYPE_ARRAY;
	}
	throw createDOMException('The parameter is not a valid key.', 'DataError');
}

function isValidIDBKey(key: unknown): boolean {
	try {
		getIDBKeyType(key);
		return true;
	} catch {
		return false;
	}
}

export function compareIDBKeys(first: unknown, second: unknown): -1 | 0 | 1 {
	const t1 = getIDBKeyType(first);
	const t2 = getIDBKeyType(second);
	if (t1 !== t2) {
		return t1 < t2 ? -1 : 1;
	}
	if (t1 === IDB_KEY_TYPE_NUMBER) {
		const a = first as number;
		const b = second as number;
		return a < b ? -1 : a > b ? 1 : 0;
	}
	if (t1 === IDB_KEY_TYPE_DATE) {
		const a = (first as Date).getTime();
		const b = (second as Date).getTime();
		return a < b ? -1 : a > b ? 1 : 0;
	}
	if (t1 === IDB_KEY_TYPE_STRING) {
		const a = first as string;
		const b = second as string;
		return a < b ? -1 : a > b ? 1 : 0;
	}
	if (t1 === IDB_KEY_TYPE_BINARY) {
		const a = getBinaryBytes(first as ArrayBuffer | ArrayBufferView);
		const b = getBinaryBytes(second as ArrayBuffer | ArrayBufferView);
		const len = Math.min(a.length, b.length);
		for (let i = 0; i < len; i++) {
			if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
		}
		return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
	}
	const a = first as unknown[];
	const b = second as unknown[];
	const len = Math.min(a.length, b.length);
	for (let i = 0; i < len; i++) {
		const cmp = compareIDBKeys(a[i], b[i]);
		if (cmp !== 0) return cmp;
	}
	return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

function extractSingleKeyPath(value: unknown, path: string): unknown {
	if (path === '') return value;
	if (path.indexOf('.') < 0) {
		if (value === null || value === undefined) return undefined;
		if (typeof value === 'string' && path === 'length') return value.length;
		if (typeof value !== 'object') return undefined;
		return (value as Record<string, unknown>)[path];
	}
	const segments = path.split('.');
	let current: unknown = value;
	for (const seg of segments) {
		if (current === null || current === undefined) return undefined;
		if (typeof current === 'string' && seg === 'length') {
			current = current.length;
			continue;
		}
		if (typeof current !== 'object') return undefined;
		current = (current as Record<string, unknown>)[seg];
	}
	return current;
}

function extractKeyByPath(
	value: unknown,
	keyPath: string | string[],
): { found: boolean; key: unknown } {
	if (Array.isArray(keyPath)) {
		const result: unknown[] = [];
		for (const p of keyPath) {
			const v = extractSingleKeyPath(value, p);
			if (v === undefined) return { found: false, key: undefined };
			result.push(v);
		}
		return { found: true, key: result };
	}
	const v = extractSingleKeyPath(value, keyPath);
	if (v === undefined) return { found: false, key: undefined };
	return { found: true, key: v };
}

function assignKeyToPath(value: unknown, keyPath: string, key: unknown): void {
	if (value === null || typeof value !== 'object') {
		throw createDOMException(
			'Cannot assign generated key to non-object value.',
			'DataError',
		);
	}
	let pos = 0;
	let current = value as Record<string, unknown>;
	for (;;) {
		const dot = keyPath.indexOf('.', pos);
		if (dot === -1) {
			const leaf = pos === 0 ? keyPath : keyPath.slice(pos);
			if (leaf === '__proto__') {
				Object.defineProperty(current, leaf, {
					value: key,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			} else {
				current[leaf] = key;
			}
			return;
		}
		const seg = keyPath.slice(pos, dot);
		const next = Object.prototype.hasOwnProperty.call(current, seg)
			? current[seg]
			: undefined;
		if (next === undefined) {
			if (seg === '__proto__') {
				Object.defineProperty(current, seg, {
					value: {},
					writable: true,
					enumerable: true,
					configurable: true,
				});
			} else {
				current[seg] = {};
			}
		} else if (next === null || typeof next !== 'object') {
			throw createDOMException(
				'The key path could not be evaluated.',
				'DataError',
			);
		}
		current = current[seg] as Record<string, unknown>;
		pos = dot + 1;
	}
}

function normalizeIDBCount(count: number | undefined): number {
	if (count === undefined) return 0;
	const raw = Number(count);
	if (!Number.isFinite(raw)) {
		throw new TypeError('count must be a non-negative integer.');
	}
	const n = Math.trunc(raw);
	if (n < 0) {
		throw new TypeError('count must be a non-negative integer.');
	}
	return n;
}

export class VirtualIDBKeyRange {
	get [Symbol.toStringTag](): string {
		return 'IDBKeyRange';
	}

	readonly lower: unknown;
	readonly upper: unknown;
	readonly lowerOpen: boolean;
	readonly upperOpen: boolean;

	constructor(
		lower: unknown,
		upper: unknown,
		lowerOpen: boolean,
		upperOpen: boolean,
	) {
		this.lower = lower;
		this.upper = upper;
		this.lowerOpen = lowerOpen;
		this.upperOpen = upperOpen;
	}

	static only(value: unknown): VirtualIDBKeyRange {
		getIDBKeyType(value);
		return new VirtualIDBKeyRange(
			cloneValue(value),
			cloneValue(value),
			false,
			false,
		);
	}

	static lowerBound(lower: unknown, open = false): VirtualIDBKeyRange {
		getIDBKeyType(lower);
		return new VirtualIDBKeyRange(
			cloneValue(lower),
			undefined,
			Boolean(open),
			true,
		);
	}

	static upperBound(upper: unknown, open = false): VirtualIDBKeyRange {
		getIDBKeyType(upper);
		return new VirtualIDBKeyRange(
			undefined,
			cloneValue(upper),
			true,
			Boolean(open),
		);
	}

	static bound(
		lower: unknown,
		upper: unknown,
		lowerOpen = false,
		upperOpen = false,
	): VirtualIDBKeyRange {
		const cmp = compareIDBKeys(lower, upper);
		if (cmp > 0 || (cmp === 0 && (lowerOpen || upperOpen))) {
			throw createDOMException(
				'The lower key is greater than the upper key.',
				'DataError',
			);
		}
		return new VirtualIDBKeyRange(
			cloneValue(lower),
			cloneValue(upper),
			Boolean(lowerOpen),
			Boolean(upperOpen),
		);
	}

	includes(key: unknown): boolean {
		getIDBKeyType(key);
		if (this.lower !== undefined) {
			const cmp = compareIDBKeys(key, this.lower);
			if (cmp < 0 || (cmp === 0 && this.lowerOpen)) return false;
		}
		if (this.upper !== undefined) {
			const cmp = compareIDBKeys(key, this.upper);
			if (cmp > 0 || (cmp === 0 && this.upperOpen)) return false;
		}
		return true;
	}
}

function normalizeQueryRange(query: unknown): VirtualIDBKeyRange | null {
	if (query === undefined || query === null) return null;
	if (query instanceof VirtualIDBKeyRange) return query;
	return VirtualIDBKeyRange.only(query);
}

export class VirtualIDBVersionChangeEvent extends VirtualEvent {
	readonly oldVersion: number;
	readonly newVersion: number | null;

	constructor(
		type: string,
		init?: { oldVersion?: number; newVersion?: number | null },
	) {
		super(type);
		this.oldVersion = init?.oldVersion ?? 0;
		const newVersion = init?.newVersion;
		this.newVersion = newVersion === undefined ? null : newVersion;
	}
}

export type VirtualIDBCursorDirection =
	'next' | 'nextunique' | 'prev' | 'prevunique';

export type VirtualIDBTransactionMode =
	'readonly' | 'readwrite' | 'versionchange';

export type VirtualIDBTransactionDurability = 'default' | 'strict' | 'relaxed';

interface StoredRecord {
	key: unknown;
	value: unknown;
}

interface StoredIndexDef {
	name: string;
	keyPath: string | string[];
	unique: boolean;
	multiEntry: boolean;
}

interface StoredObjectStoreData {
	name: string;
	keyPath: string | string[] | null;
	autoIncrement: boolean;
	keyGenerator: number;
	records: StoredRecord[];
	indexes: Map<string, StoredIndexDef>;
}

interface StoredDatabaseData {
	name: string;
	version: number;
	stores: Map<string, StoredObjectStoreData>;
	connections: Set<VirtualIDBDatabase>;
	waiters: Array<() => void>;
}

function snapshotStoreData(
	store: StoredObjectStoreData,
): StoredObjectStoreData {
	const indexes = new Map<string, StoredIndexDef>();
	for (const [k, idx] of store.indexes.entries()) {
		indexes.set(k, {
			name: idx.name,
			keyPath: Array.isArray(idx.keyPath) ? idx.keyPath.slice() : idx.keyPath,
			unique: idx.unique,
			multiEntry: idx.multiEntry,
		});
	}
	return {
		name: store.name,
		keyPath: Array.isArray(store.keyPath)
			? store.keyPath.slice()
			: store.keyPath,
		autoIncrement: store.autoIncrement,
		keyGenerator: store.keyGenerator,
		records: store.records.map((r) => ({
			key: cloneValue(r.key),
			value: cloneValue(r.value),
		})),
		indexes,
	};
}

function extractIndexKeys(value: unknown, indexDef: StoredIndexDef): unknown[] {
	const extracted = extractKeyByPath(value, indexDef.keyPath);
	if (!extracted.found) return [];
	if (indexDef.multiEntry && Array.isArray(extracted.key)) {
		const valid: unknown[] = [];
		for (const item of extracted.key) {
			if (!isValidIDBKey(item)) continue;
			if (!valid.some((existing) => compareIDBKeys(existing, item) === 0)) {
				valid.push(item);
			}
		}
		return valid;
	}
	if (!isValidIDBKey(extracted.key)) return [];
	return [extracted.key];
}

export class VirtualIDBRequest<T = unknown> extends VirtualEventTarget {
	#readyState: 'pending' | 'done' = 'pending';
	#result: T | undefined = undefined;
	#error: Error | null = null;
	source: VirtualIDBObjectStore | VirtualIDBIndex | VirtualIDBCursor | null;
	transaction: VirtualIDBTransaction | null;
	onsuccess: ((ev: VirtualEvent) => void) | null = null;
	onerror: ((ev: VirtualEvent) => void) | null = null;

	constructor(
		source:
			VirtualIDBObjectStore | VirtualIDBIndex | VirtualIDBCursor | null = null,
		transaction: VirtualIDBTransaction | null = null,
	) {
		super();
		this.source = source;
		this.transaction = transaction;
	}

	get readyState(): 'pending' | 'done' {
		return this.#readyState;
	}

	get result(): T {
		if (this.#readyState !== 'done') {
			throw createDOMException(
				'The request has not finished.',
				'InvalidStateError',
			);
		}
		return this.#result as T;
	}

	get error(): Error | null {
		if (this.#readyState !== 'done') {
			throw createDOMException(
				'The request has not finished.',
				'InvalidStateError',
			);
		}
		return this.#error;
	}

	/** @internal */
	_resetToPending(): void {
		this.#readyState = 'pending';
		this.#result = undefined;
		this.#error = null;
	}

	/** @internal */
	_resolve(value: T, event?: VirtualEvent): void {
		this.#readyState = 'done';
		this.#result = value;
		this.#error = null;
		this.dispatchEvent(event ?? new VirtualEvent('success'));
	}

	/** @internal */
	_reject(error: Error): boolean {
		this.#readyState = 'done';
		this.#result = undefined;
		this.#error = error;
		return !this.dispatchEvent(new VirtualEvent('error', { cancelable: true }));
	}
}

export class VirtualIDBOpenDBRequest extends VirtualIDBRequest<
	VirtualIDBDatabase | undefined
> {
	onupgradeneeded: ((ev: VirtualIDBVersionChangeEvent) => void) | null = null;
	onblocked: ((ev: VirtualIDBVersionChangeEvent) => void) | null = null;
}

interface CursorEntry {
	key: unknown;
	primaryKey: unknown;
	value: unknown;
}

export class VirtualIDBCursor {
	readonly source: VirtualIDBObjectStore | VirtualIDBIndex;
	readonly direction: VirtualIDBCursorDirection;
	readonly request: VirtualIDBRequest<any>;
	#entries: CursorEntry[];
	#index: number;
	#gotValue = true;
	readonly #keyOnly: boolean;
	readonly #store: VirtualIDBObjectStore;

	constructor(
		source: VirtualIDBObjectStore | VirtualIDBIndex,
		store: VirtualIDBObjectStore,
		direction: VirtualIDBCursorDirection,
		request: VirtualIDBRequest<any>,
		entries: CursorEntry[],
		index: number,
		keyOnly: boolean,
	) {
		this.source = source;
		this.#store = store;
		this.direction = direction;
		this.request = request;
		this.#entries = entries;
		this.#index = index;
		this.#keyOnly = keyOnly;
	}

	get key(): unknown {
		return cloneValue(this.#entries[this.#index]?.key);
	}

	get primaryKey(): unknown {
		return cloneValue(this.#entries[this.#index]?.primaryKey);
	}

	/** @internal */
	_currentValue(): unknown {
		return cloneValue(this.#entries[this.#index]?.value);
	}

	advance(count: number): void {
		const raw = Number(count);
		if (!Number.isFinite(raw)) {
			throw new TypeError('Cursor advance count must be a positive integer.');
		}
		const n = Math.trunc(raw);
		if (n <= 0) {
			throw new TypeError('Cursor advance count must be a positive integer.');
		}
		if (!this.#gotValue) {
			throw createDOMException(
				'The cursor is currently iterating.',
				'InvalidStateError',
			);
		}
		this.#gotValue = false;
		const nextIdx = this.#index + n;
		this.#scheduleStep(nextIdx);
	}

	continue(key?: unknown): void {
		if (!this.#gotValue) {
			throw createDOMException(
				'The cursor is currently iterating.',
				'InvalidStateError',
			);
		}
		if (key !== undefined) {
			const cmp = compareIDBKeys(key, this.#entries[this.#index].key);
			const isPrev =
				this.direction === 'prev' || this.direction === 'prevunique';
			if ((!isPrev && cmp <= 0) || (isPrev && cmp >= 0)) {
				throw createDOMException(
					'The parameter is less than or equal to this cursor position.',
					'DataError',
				);
			}
		}
		this.#gotValue = false;
		let nextIdx = this.#index + 1;
		if (key !== undefined) {
			const isPrev =
				this.direction === 'prev' || this.direction === 'prevunique';
			while (nextIdx < this.#entries.length) {
				const cmp = compareIDBKeys(this.#entries[nextIdx].key, key);
				if ((!isPrev && cmp >= 0) || (isPrev && cmp <= 0)) break;
				nextIdx++;
			}
		}
		this.#scheduleStep(nextIdx);
	}

	continuePrimaryKey(key: unknown, primaryKey: unknown): void {
		if (!(this.source instanceof VirtualIDBIndex)) {
			throw createDOMException(
				'The cursor source is not an index.',
				'InvalidAccessError',
			);
		}
		if (this.direction !== 'next' && this.direction !== 'prev') {
			throw createDOMException(
				'The cursor direction is not "next" or "prev".',
				'InvalidAccessError',
			);
		}
		if (!this.#gotValue) {
			throw createDOMException(
				'The cursor is currently iterating.',
				'InvalidStateError',
			);
		}
		getIDBKeyType(key);
		getIDBKeyType(primaryKey);
		const isPrev = this.direction === 'prev';
		const currentEntry = this.#entries[this.#index];
		const curKCmp = compareIDBKeys(key, currentEntry.key);
		const curPkCmp = compareIDBKeys(primaryKey, currentEntry.primaryKey);
		if (
			(!isPrev && (curKCmp < 0 || (curKCmp === 0 && curPkCmp <= 0))) ||
			(isPrev && (curKCmp > 0 || (curKCmp === 0 && curPkCmp >= 0)))
		) {
			throw createDOMException(
				'The parameter is less than or equal to this cursor position.',
				'DataError',
			);
		}
		this.#gotValue = false;
		let nextIdx = this.#index + 1;
		while (nextIdx < this.#entries.length) {
			const kCmp = compareIDBKeys(this.#entries[nextIdx].key, key);
			const pkCmp = compareIDBKeys(
				this.#entries[nextIdx].primaryKey,
				primaryKey,
			);
			if (!isPrev) {
				if (kCmp > 0 || (kCmp === 0 && pkCmp >= 0)) break;
			} else {
				if (kCmp < 0 || (kCmp === 0 && pkCmp <= 0)) break;
			}
			nextIdx++;
		}
		this.#scheduleStep(nextIdx);
	}

	update(value: unknown): VirtualIDBRequest {
		if (this.#keyOnly) {
			throw createDOMException(
				'Cannot update via a key cursor.',
				'InvalidStateError',
			);
		}
		const pk = this.#entries[this.#index].primaryKey;
		if (this.#store.keyPath !== null) {
			const extracted = extractKeyByPath(value, this.#store.keyPath);
			if (!extracted.found || !isValidIDBKey(extracted.key)) {
				throw createDOMException(
					'Evaluating the object store key path did not yield a valid key.',
					'DataError',
				);
			}
			if (compareIDBKeys(extracted.key, pk) !== 0) {
				throw createDOMException(
					'The key evaluated from the value does not match the cursor primary key.',
					'DataError',
				);
			}
			return this.#store.put(value);
		}
		return this.#store.put(value, pk);
	}

	delete(): VirtualIDBRequest<undefined> {
		if (this.#keyOnly) {
			throw createDOMException(
				'Cannot delete via a key cursor.',
				'InvalidStateError',
			);
		}
		const pk = this.#entries[this.#index].primaryKey;
		return this.#store.delete(pk);
	}

	#scheduleStep(nextIdx: number): void {
		this.request._resetToPending();
		this.#store.transaction._enqueueRequest(this.request, () => {
			if (nextIdx >= this.#entries.length) {
				return null;
			}
			this.#index = nextIdx;
			this.#gotValue = true;
			return this;
		});
	}
}

export class VirtualIDBCursorWithValue extends VirtualIDBCursor {
	get value(): unknown {
		return this._currentValue();
	}
}

function buildCursorEntries(
	entries: CursorEntry[],
	range: VirtualIDBKeyRange | null,
	direction: VirtualIDBCursorDirection,
): CursorEntry[] {
	const filtered = range
		? entries.filter((e) => range.includes(e.key))
		: entries.slice();
	if (filtered.length > 1) {
		let sorted = true;
		for (let i = 1; i < filtered.length; i++) {
			const prev = filtered[i - 1];
			const curr = filtered[i];
			const kCmp = compareIDBKeys(curr.key, prev.key);
			if (
				kCmp < 0 ||
				(kCmp === 0 && compareIDBKeys(curr.primaryKey, prev.primaryKey) < 0)
			) {
				sorted = false;
				break;
			}
		}
		if (!sorted) {
			filtered.sort((a, b) => {
				const kCmp = compareIDBKeys(a.key, b.key);
				if (kCmp !== 0) return kCmp;
				return compareIDBKeys(a.primaryKey, b.primaryKey);
			});
		}
	}
	const isUnique = direction === 'nextunique' || direction === 'prevunique';
	const result = isUnique ? [] : filtered;
	if (isUnique) {
		for (const entry of filtered) {
			if (
				result.length === 0 ||
				compareIDBKeys(result[result.length - 1].key, entry.key) !== 0
			) {
				result.push(entry);
			}
		}
	}
	if (direction === 'prev' || direction === 'prevunique') {
		result.reverse();
	}
	return result;
}

export class VirtualIDBIndex {
	readonly name: string;
	readonly objectStore: VirtualIDBObjectStore;
	readonly keyPath: string | string[];
	readonly multiEntry: boolean;
	readonly unique: boolean;
	readonly #def: StoredIndexDef;

	constructor(objectStore: VirtualIDBObjectStore, def: StoredIndexDef) {
		this.objectStore = objectStore;
		this.#def = def;
		this.name = def.name;
		this.keyPath = Array.isArray(def.keyPath)
			? def.keyPath.slice()
			: def.keyPath;
		this.multiEntry = def.multiEntry;
		this.unique = def.unique;
	}

	#collectEntries(
		query?: unknown,
		direction: VirtualIDBCursorDirection = 'next',
	): CursorEntry[] {
		const range = normalizeQueryRange(query);
		const raw: CursorEntry[] = [];
		for (const rec of this.objectStore._getRecords()) {
			const keys = extractIndexKeys(rec.value, this.#def);
			for (const idxKey of keys) {
				raw.push({ key: idxKey, primaryKey: rec.key, value: rec.value });
			}
		}
		return buildCursorEntries(raw, range, direction);
	}

	get(query: unknown): VirtualIDBRequest {
		const range = normalizeQueryRange(query);
		if (!range) {
			throw createDOMException('A key or key range is required.', 'DataError');
		}
		const req = new VirtualIDBRequest(this, this.objectStore.transaction);
		this.objectStore.transaction._enqueueRequest(req, () => {
			const entries = this.#collectEntries(range, 'next');
			return entries.length > 0 ? cloneValue(entries[0].value) : undefined;
		});
		return req;
	}

	getKey(query: unknown): VirtualIDBRequest {
		const range = normalizeQueryRange(query);
		if (!range) {
			throw createDOMException('A key or key range is required.', 'DataError');
		}
		const req = new VirtualIDBRequest(this, this.objectStore.transaction);
		this.objectStore.transaction._enqueueRequest(req, () => {
			const entries = this.#collectEntries(range, 'next');
			return entries.length > 0 ? cloneValue(entries[0].primaryKey) : undefined;
		});
		return req;
	}

	getAll(query?: unknown, count?: number): VirtualIDBRequest<unknown[]> {
		const range = normalizeQueryRange(query);
		const limit = normalizeIDBCount(count);
		const req = new VirtualIDBRequest<unknown[]>(
			this,
			this.objectStore.transaction,
		);
		this.objectStore.transaction._enqueueRequest(req, () => {
			const entries = this.#collectEntries(range, 'next');
			const n = limit > 0 && limit < entries.length ? limit : entries.length;
			const out = new Array<unknown>(n);
			for (let i = 0; i < n; i++) out[i] = cloneValue(entries[i].value);
			return out;
		});
		return req;
	}

	getAllKeys(query?: unknown, count?: number): VirtualIDBRequest<unknown[]> {
		const range = normalizeQueryRange(query);
		const limit = normalizeIDBCount(count);
		const req = new VirtualIDBRequest<unknown[]>(
			this,
			this.objectStore.transaction,
		);
		this.objectStore.transaction._enqueueRequest(req, () => {
			const entries = this.#collectEntries(range, 'next');
			const n = limit > 0 && limit < entries.length ? limit : entries.length;
			const out = new Array<unknown>(n);
			for (let i = 0; i < n; i++) out[i] = cloneValue(entries[i].primaryKey);
			return out;
		});
		return req;
	}

	getAllRecords(options?: {
		query?: unknown;
		count?: number;
		direction?: VirtualIDBCursorDirection;
	}): VirtualIDBRequest<
		Array<{ key: unknown; primaryKey: unknown; value: unknown }>
	> {
		const range = normalizeQueryRange(options?.query);
		const limit = normalizeIDBCount(options?.count);
		const dir = options?.direction ?? 'next';
		const req = new VirtualIDBRequest<
			Array<{ key: unknown; primaryKey: unknown; value: unknown }>
		>(this, this.objectStore.transaction);
		this.objectStore.transaction._enqueueRequest(req, () => {
			const entries = this.#collectEntries(range, dir);
			const n = limit > 0 && limit < entries.length ? limit : entries.length;
			const out = new Array<{
				key: unknown;
				primaryKey: unknown;
				value: unknown;
			}>(n);
			for (let i = 0; i < n; i++) {
				const e = entries[i];
				out[i] = {
					key: cloneValue(e.key),
					primaryKey: cloneValue(e.primaryKey),
					value: cloneValue(e.value),
				};
			}
			return out;
		});
		return req;
	}

	count(query?: unknown): VirtualIDBRequest<number> {
		const range = normalizeQueryRange(query);
		const req = new VirtualIDBRequest<number>(
			this,
			this.objectStore.transaction,
		);
		this.objectStore.transaction._enqueueRequest(req, () => {
			return this.#collectEntries(range, 'next').length;
		});
		return req;
	}

	openCursor(
		query?: unknown,
		direction: VirtualIDBCursorDirection = 'next',
	): VirtualIDBRequest<VirtualIDBCursorWithValue | null> {
		const range = normalizeQueryRange(query);
		const req = new VirtualIDBRequest<VirtualIDBCursorWithValue | null>(
			this,
			this.objectStore.transaction,
		);
		this.objectStore.transaction._enqueueRequest(req, () => {
			const entries = this.#collectEntries(range, direction);
			if (entries.length === 0) return null;
			return new VirtualIDBCursorWithValue(
				this,
				this.objectStore,
				direction,
				req,
				entries,
				0,
				false,
			);
		});
		return req;
	}

	openKeyCursor(
		query?: unknown,
		direction: VirtualIDBCursorDirection = 'next',
	): VirtualIDBRequest<VirtualIDBCursor | null> {
		const range = normalizeQueryRange(query);
		const req = new VirtualIDBRequest<VirtualIDBCursor | null>(
			this,
			this.objectStore.transaction,
		);
		this.objectStore.transaction._enqueueRequest(req, () => {
			const entries = this.#collectEntries(range, direction);
			if (entries.length === 0) return null;
			return new VirtualIDBCursor(
				this,
				this.objectStore,
				direction,
				req,
				entries,
				0,
				true,
			);
		});
		return req;
	}
}

export class VirtualIDBObjectStore {
	readonly transaction: VirtualIDBTransaction;
	readonly #data: StoredObjectStoreData;

	constructor(transaction: VirtualIDBTransaction, data: StoredObjectStoreData) {
		this.transaction = transaction;
		this.#data = data;
	}

	get name(): string {
		return this.#data.name;
	}

	get keyPath(): string | string[] | null {
		if (Array.isArray(this.#data.keyPath)) {
			return this.#data.keyPath.slice();
		}
		return this.#data.keyPath;
	}

	get autoIncrement(): boolean {
		return this.#data.autoIncrement;
	}

	get indexNames(): VirtualDOMStringList {
		return new VirtualDOMStringList(this.#data.indexes.keys());
	}

	/** @internal */
	_getRecords(): StoredRecord[] {
		return this.#data.records;
	}

	#assertWritable(): void {
		if (this.transaction.mode === 'readonly') {
			throw createDOMException(
				'The transaction is read-only.',
				'ReadOnlyError',
			);
		}
	}

	#resolveRecordKey(clonedValue: unknown, explicitKey?: unknown): unknown {
		const hasKeyPath = this.#data.keyPath !== null;
		if (hasKeyPath && explicitKey !== undefined) {
			throw createDOMException(
				'The object store uses in-line keys and the key parameter was provided.',
				'DataError',
			);
		}
		if (!hasKeyPath && explicitKey === undefined && !this.#data.autoIncrement) {
			throw createDOMException(
				'The object store uses out-of-line keys and has no key generator.',
				'DataError',
			);
		}

		let resolvedKey: unknown = explicitKey;
		if (hasKeyPath) {
			const extracted = extractKeyByPath(
				clonedValue,
				this.#data.keyPath as string | string[],
			);
			if (extracted.found) {
				resolvedKey = extracted.key;
			} else if (this.#data.autoIncrement) {
				if (typeof this.#data.keyPath !== 'string') {
					throw createDOMException(
						'Cannot generate key for array keyPath.',
						'DataError',
					);
				}
				resolvedKey = this.#data.keyGenerator;
				assignKeyToPath(clonedValue, this.#data.keyPath, resolvedKey);
				this.transaction._ensureStoreSnapshot(this.#data.name);
				this.#data.keyGenerator += 1;
			} else {
				throw createDOMException(
					'Evaluating the object store key path did not yield a value.',
					'DataError',
				);
			}
		} else if (resolvedKey === undefined) {
			this.transaction._ensureStoreSnapshot(this.#data.name);
			resolvedKey = this.#data.keyGenerator;
			this.#data.keyGenerator += 1;
		}

		getIDBKeyType(resolvedKey);
		if (
			this.#data.autoIncrement &&
			typeof resolvedKey === 'number' &&
			Number.isFinite(resolvedKey) &&
			resolvedKey >= this.#data.keyGenerator
		) {
			this.transaction._ensureStoreSnapshot(this.#data.name);
			this.#data.keyGenerator = Math.floor(resolvedKey) + 1;
		}
		return cloneValue(resolvedKey);
	}

	#writeRecord(
		value: unknown,
		key: unknown | undefined,
		noOverwrite: boolean,
	): VirtualIDBRequest {
		this.#assertWritable();
		const cloned = cloneValue(value);
		const recordKey = this.#resolveRecordKey(cloned, key);
		const req = new VirtualIDBRequest(this, this.transaction);
		this.transaction._enqueueRequest(req, () => {
			const records = this.#data.records;
			const rLen = records.length;
			let existingIdx = -1;
			if (rLen > 0) {
				const tailCmp = compareIDBKeys(records[rLen - 1].key, recordKey);
				if (tailCmp === 0) {
					existingIdx = rLen - 1;
				} else if (tailCmp > 0) {
					let lo = 0;
					let hi = rLen - 1;
					while (lo <= hi) {
						const mid = (lo + hi) >>> 1;
						const cmp = compareIDBKeys(records[mid].key, recordKey);
						if (cmp === 0) {
							existingIdx = mid;
							break;
						}
						if (cmp < 0) lo = mid + 1;
						else hi = mid - 1;
					}
				}
			}
			if (noOverwrite && existingIdx !== -1) {
				throw createDOMException(
					'Key already exists in the object store.',
					'ConstraintError',
				);
			}

			// Enforce unique index constraints before mutating.
			for (const indexDef of this.#data.indexes.values()) {
				if (!indexDef.unique) continue;
				const newKeys = extractIndexKeys(cloned, indexDef);
				for (const newIdxKey of newKeys) {
					for (let i = 0; i < this.#data.records.length; i++) {
						if (i === existingIdx) continue;
						const existingKeys = extractIndexKeys(
							this.#data.records[i].value,
							indexDef,
						);
						if (
							existingKeys.some((ek) => compareIDBKeys(ek, newIdxKey) === 0)
						) {
							throw createDOMException(
								`Unique index "${indexDef.name}" constraint violated.`,
								'ConstraintError',
							);
						}
					}
				}
			}

			this.transaction._ensureStoreSnapshot(this.#data.name);
			if (existingIdx !== -1) {
				this.#data.records[existingIdx] = { key: recordKey, value: cloned };
			} else {
				const records = this.#data.records;
				const rec = { key: recordKey, value: cloned };
				const rLen = records.length;
				if (
					rLen === 0 ||
					compareIDBKeys(records[rLen - 1].key, recordKey) <= 0
				) {
					records.push(rec);
				} else {
					let lo = 0;
					let hi = rLen;
					while (lo < hi) {
						const mid = (lo + hi) >>> 1;
						if (compareIDBKeys(records[mid].key, recordKey) <= 0) {
							lo = mid + 1;
						} else {
							hi = mid;
						}
					}
					records.splice(lo, 0, rec);
				}
			}
			return cloneValue(recordKey);
		});
		return req;
	}

	add(value: unknown, key?: unknown): VirtualIDBRequest {
		return this.#writeRecord(value, key, true);
	}

	put(value: unknown, key?: unknown): VirtualIDBRequest {
		return this.#writeRecord(value, key, false);
	}

	#findInRange(range: VirtualIDBKeyRange): StoredRecord | undefined {
		const records = this.#data.records;
		const len = records.length;
		if (len === 0) return undefined;
		let lo = 0;
		if (range.lower !== undefined) {
			let hi = len;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				const cmp = compareIDBKeys(records[mid].key, range.lower);
				if (range.lowerOpen ? cmp <= 0 : cmp < 0) {
					lo = mid + 1;
				} else {
					hi = mid;
				}
			}
			if (lo >= len) return undefined;
		}
		const candidate = records[lo];
		return range.includes(candidate.key) ? candidate : undefined;
	}

	get(query: unknown): VirtualIDBRequest {
		const range = normalizeQueryRange(query);
		if (!range) {
			throw createDOMException('A key or key range is required.', 'DataError');
		}
		const req = new VirtualIDBRequest(this, this.transaction);
		this.transaction._enqueueRequest(req, () => {
			const match = this.#findInRange(range);
			return match ? cloneValue(match.value) : undefined;
		});
		return req;
	}

	getKey(query: unknown): VirtualIDBRequest {
		const range = normalizeQueryRange(query);
		if (!range) {
			throw createDOMException('A key or key range is required.', 'DataError');
		}
		const req = new VirtualIDBRequest(this, this.transaction);
		this.transaction._enqueueRequest(req, () => {
			const match = this.#findInRange(range);
			return match ? cloneValue(match.key) : undefined;
		});
		return req;
	}

	#rangeBounds(range: VirtualIDBKeyRange | null): [number, number] {
		const records = this.#data.records;
		const len = records.length;
		if (len === 0 || !range) return [0, len];
		let lo = 0;
		if (range.lower !== undefined) {
			let hi = len;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				const cmp = compareIDBKeys(records[mid].key, range.lower);
				if (range.lowerOpen ? cmp <= 0 : cmp < 0) lo = mid + 1;
				else hi = mid;
			}
		}
		let hi = len;
		if (range.upper !== undefined) {
			let rlo = lo;
			while (rlo < hi) {
				const mid = (rlo + hi) >>> 1;
				const cmp = compareIDBKeys(records[mid].key, range.upper);
				if (range.upperOpen ? cmp >= 0 : cmp > 0) hi = mid;
				else rlo = mid + 1;
			}
		}
		return [lo, hi];
	}

	getAll(query?: unknown, count?: number): VirtualIDBRequest<unknown[]> {
		const range = normalizeQueryRange(query);
		const limit = normalizeIDBCount(count);
		const req = new VirtualIDBRequest<unknown[]>(this, this.transaction);
		this.transaction._enqueueRequest(req, () => {
			const [start, end] = this.#rangeBounds(range);
			const total = end - start;
			if (total <= 0) return [];
			const take = limit > 0 && limit < total ? limit : total;
			const records = this.#data.records;
			const out = new Array<unknown>(take);
			for (let i = 0; i < take; i++) {
				out[i] = cloneValue(records[start + i].value);
			}
			return out;
		});
		return req;
	}

	getAllKeys(query?: unknown, count?: number): VirtualIDBRequest<unknown[]> {
		const range = normalizeQueryRange(query);
		const limit = normalizeIDBCount(count);
		const req = new VirtualIDBRequest<unknown[]>(this, this.transaction);
		this.transaction._enqueueRequest(req, () => {
			const [start, end] = this.#rangeBounds(range);
			const total = end - start;
			if (total <= 0) return [];
			const take = limit > 0 && limit < total ? limit : total;
			const records = this.#data.records;
			const out = new Array<unknown>(take);
			for (let i = 0; i < take; i++) {
				out[i] = cloneValue(records[start + i].key);
			}
			return out;
		});
		return req;
	}

	getAllRecords(options?: {
		query?: unknown;
		count?: number;
		direction?: VirtualIDBCursorDirection;
	}): VirtualIDBRequest<
		Array<{ key: unknown; primaryKey: unknown; value: unknown }>
	> {
		const range = normalizeQueryRange(options?.query);
		const limit = normalizeIDBCount(options?.count);
		const dir = options?.direction ?? 'next';
		const req = new VirtualIDBRequest<
			Array<{ key: unknown; primaryKey: unknown; value: unknown }>
		>(this, this.transaction);
		this.transaction._enqueueRequest(req, () => {
			const records = this.#data.records;
			const reverse = dir === 'prev' || dir === 'prevunique';
			const out: Array<{ key: unknown; primaryKey: unknown; value: unknown }> =
				[];
			if (reverse) {
				for (let i = records.length - 1; i >= 0; i--) {
					const r = records[i];
					if (range && !range.includes(r.key)) continue;
					out.push({
						key: cloneValue(r.key),
						primaryKey: cloneValue(r.key),
						value: cloneValue(r.value),
					});
					if (limit > 0 && out.length >= limit) break;
				}
			} else {
				for (let i = 0; i < records.length; i++) {
					const r = records[i];
					if (range && !range.includes(r.key)) continue;
					out.push({
						key: cloneValue(r.key),
						primaryKey: cloneValue(r.key),
						value: cloneValue(r.value),
					});
					if (limit > 0 && out.length >= limit) break;
				}
			}
			return out;
		});
		return req;
	}

	delete(query: unknown): VirtualIDBRequest<undefined> {
		this.#assertWritable();
		const range = normalizeQueryRange(query);
		if (!range) {
			throw createDOMException('A key or key range is required.', 'DataError');
		}
		const req = new VirtualIDBRequest<undefined>(this, this.transaction);
		this.transaction._enqueueRequest(req, () => {
			const [start, end] = this.#rangeBounds(range);
			if (end <= start) return undefined;
			this.transaction._ensureStoreSnapshot(this.#data.name);
			this.#data.records.splice(start, end - start);
			return undefined;
		});
		return req;
	}

	clear(): VirtualIDBRequest<undefined> {
		this.#assertWritable();
		const req = new VirtualIDBRequest<undefined>(this, this.transaction);
		this.transaction._enqueueRequest(req, () => {
			this.transaction._ensureStoreSnapshot(this.#data.name);
			this.#data.records = [];
			return undefined;
		});
		return req;
	}

	count(query?: unknown): VirtualIDBRequest<number> {
		const range = normalizeQueryRange(query);
		const req = new VirtualIDBRequest<number>(this, this.transaction);
		this.transaction._enqueueRequest(req, () => {
			if (!range) return this.#data.records.length;
			const [start, end] = this.#rangeBounds(range);
			return end > start ? end - start : 0;
		});
		return req;
	}

	createIndex(
		name: string,
		keyPath: string | string[],
		options?: { unique?: boolean; multiEntry?: boolean },
	): VirtualIDBIndex {
		if (this.transaction.mode !== 'versionchange') {
			throw createDOMException(
				'createIndex can only be called during a versionchange transaction.',
				'InvalidStateError',
			);
		}
		const indexName = String(name);
		if (this.#data.indexes.has(indexName)) {
			throw createDOMException(
				`An index with the name "${indexName}" already exists.`,
				'ConstraintError',
			);
		}
		const normalizedKeyPath = Array.isArray(keyPath)
			? toStringArray(keyPath)
			: String(keyPath);
		if (Array.isArray(normalizedKeyPath) && normalizedKeyPath.length === 0) {
			throw createDOMException(
				'The keyPath argument must not be an empty sequence.',
				'SyntaxError',
			);
		}
		const multiEntry = Boolean(options?.multiEntry);
		if (multiEntry && Array.isArray(normalizedKeyPath)) {
			throw createDOMException(
				'The multiEntry flag cannot be true when keyPath is an array.',
				'InvalidAccessError',
			);
		}
		const def: StoredIndexDef = {
			name: indexName,
			keyPath: normalizedKeyPath,
			unique: Boolean(options?.unique),
			multiEntry,
		};

		if (def.unique) {
			const seen: unknown[] = [];
			for (const rec of this.#data.records) {
				const keys = extractIndexKeys(rec.value, def);
				for (const k of keys) {
					if (seen.some((s) => compareIDBKeys(s, k) === 0)) {
						throw createDOMException(
							`Unique index "${indexName}" cannot be created over duplicate keys.`,
							'ConstraintError',
						);
					}
					seen.push(k);
				}
			}
		}

		this.transaction._ensureStoreSnapshot(this.#data.name);
		this.#data.indexes.set(indexName, def);
		return new VirtualIDBIndex(this, def);
	}

	deleteIndex(name: string): void {
		if (this.transaction.mode !== 'versionchange') {
			throw createDOMException(
				'deleteIndex can only be called during a versionchange transaction.',
				'InvalidStateError',
			);
		}
		const indexName = String(name);
		if (!this.#data.indexes.has(indexName)) {
			throw createDOMException(
				`The specified index "${indexName}" was not found.`,
				'NotFoundError',
			);
		}
		this.transaction._ensureStoreSnapshot(this.#data.name);
		this.#data.indexes.delete(indexName);
	}

	index(name: string): VirtualIDBIndex {
		const indexName = String(name);
		const def = this.#data.indexes.get(indexName);
		if (!def) {
			throw createDOMException(
				`The specified index "${indexName}" was not found.`,
				'NotFoundError',
			);
		}
		return new VirtualIDBIndex(this, def);
	}

	#buildCursorEntries(
		range: VirtualIDBKeyRange | null,
		direction: VirtualIDBCursorDirection,
	): CursorEntry[] {
		const records = this.#data.records;
		const raw: CursorEntry[] = [];
		for (let i = 0; i < records.length; i++) {
			const r = records[i];
			if (range && !range.includes(r.key)) continue;
			raw.push({
				key: r.key,
				primaryKey: r.key,
				value: r.value,
			});
		}
		return buildCursorEntries(raw, null, direction);
	}

	openCursor(
		query?: unknown,
		direction: VirtualIDBCursorDirection = 'next',
	): VirtualIDBRequest<VirtualIDBCursorWithValue | null> {
		const range = normalizeQueryRange(query);
		const req = new VirtualIDBRequest<VirtualIDBCursorWithValue | null>(
			this,
			this.transaction,
		);
		this.transaction._enqueueRequest(req, () => {
			const entries = this.#buildCursorEntries(range, direction);
			if (entries.length === 0) return null;
			return new VirtualIDBCursorWithValue(
				this,
				this,
				direction,
				req,
				entries,
				0,
				false,
			);
		});
		return req;
	}

	openKeyCursor(
		query?: unknown,
		direction: VirtualIDBCursorDirection = 'next',
	): VirtualIDBRequest<VirtualIDBCursor | null> {
		const range = normalizeQueryRange(query);
		const req = new VirtualIDBRequest<VirtualIDBCursor | null>(
			this,
			this.transaction,
		);
		this.transaction._enqueueRequest(req, () => {
			const entries = this.#buildCursorEntries(range, direction);
			if (entries.length === 0) return null;
			return new VirtualIDBCursor(this, this, direction, req, entries, 0, true);
		});
		return req;
	}
}

export class VirtualIDBTransaction extends VirtualEventTarget {
	readonly db: VirtualIDBDatabase;
	readonly mode: VirtualIDBTransactionMode;
	readonly durability: VirtualIDBTransactionDurability;
	readonly #storeScope: Set<string>;
	readonly #dbData: StoredDatabaseData;
	readonly #rollbackStores: Map<string, StoredObjectStoreData> | null;
	readonly #createdStores: Set<string> | null;
	readonly #rollbackVersion: number;
	#state: 'active' | 'committing' | 'finished' | 'aborted' = 'active';
	#pendingCount = 0;
	#commitScheduled = false;
	#error: Error | null = null;
	oncomplete: ((ev: VirtualEvent) => void) | null = null;
	onerror: ((ev: VirtualEvent) => void) | null = null;
	onabort: ((ev: VirtualEvent) => void) | null = null;

	constructor(
		db: VirtualIDBDatabase,
		dbData: StoredDatabaseData,
		storeNames: Iterable<string>,
		mode: VirtualIDBTransactionMode,
		durability: VirtualIDBTransactionDurability = 'default',
	) {
		super();
		this.db = db;
		this.#dbData = dbData;
		this.mode = mode;
		this.durability = durability;
		this.#storeScope = new Set(storeNames);
		this.#rollbackVersion = dbData.version;

		if (mode === 'readwrite' || mode === 'versionchange') {
			// Copy-on-write: snapshot only stores in scope when first mutated.
			this.#rollbackStores = new Map();
			this.#createdStores = new Set();
		} else {
			this.#rollbackStores = null;
			this.#createdStores = null;
		}

		this.#scheduleAutoCommit();
	}

	/** @internal */
	_ensureStoreSnapshot(storeName: string): void {
		if (this.#rollbackStores === null || this.#createdStores === null) return;
		if (
			this.#rollbackStores.has(storeName) ||
			this.#createdStores.has(storeName)
		) {
			return;
		}
		if (this.mode !== 'versionchange' && !this.#storeScope.has(storeName)) {
			return;
		}
		const store = this.#dbData.stores.get(storeName);
		if (store) {
			this.#rollbackStores.set(storeName, snapshotStoreData(store));
		}
	}

	/** @internal */
	_recordCreatedStore(storeName: string): void {
		if (this.#rollbackStores === null || this.#createdStores === null) return;
		if (!this.#rollbackStores.has(storeName)) {
			this.#createdStores.add(storeName);
		}
	}

	get objectStoreNames(): VirtualDOMStringList {
		if (this.mode === 'versionchange') {
			return new VirtualDOMStringList(this.#dbData.stores.keys());
		}
		return new VirtualDOMStringList(this.#storeScope);
	}

	get error(): Error | null {
		return this.#error;
	}

	objectStore(name: string): VirtualIDBObjectStore {
		const storeName = String(name);
		if (
			this.#state === 'committing' ||
			this.#state === 'finished' ||
			this.#state === 'aborted'
		) {
			throw createDOMException(
				'The transaction is no longer active.',
				'InvalidStateError',
			);
		}
		if (this.mode !== 'versionchange' && !this.#storeScope.has(storeName)) {
			throw createDOMException(
				`The object store "${storeName}" is not in this transaction's scope.`,
				'NotFoundError',
			);
		}
		const storeData = this.#dbData.stores.get(storeName);
		if (!storeData) {
			throw createDOMException(
				`The object store "${storeName}" was not found.`,
				'NotFoundError',
			);
		}
		return new VirtualIDBObjectStore(this, storeData);
	}

	/** @internal */
	_enqueueRequest<T>(request: VirtualIDBRequest<T>, task: () => T): void {
		if (this.#state === 'committing') {
			throw createDOMException(
				'The transaction is committing and no longer accepts requests.',
				'InvalidStateError',
			);
		}
		if (this.#state === 'aborted' || this.#state === 'finished') {
			throw createDOMException(
				'The transaction is no longer active.',
				'TransactionInactiveError',
			);
		}
		this.#pendingCount += 1;
		queueMicrotask(() => {
			this.#pendingCount -= 1;
			if (this.#state === 'aborted') {
				const abortErr = createDOMException(
					'The transaction was aborted.',
					'AbortError',
				);
				request._reject(abortErr);
				return;
			}
			try {
				const result = task();
				request._resolve(result);
			} catch (err) {
				const error =
					err instanceof Error
						? err
						: createDOMException(String(err), 'UnknownError');
				const reqPrevented = request._reject(error);
				const txErrEvent = new VirtualEvent('error', { cancelable: true });
				this.dispatchEvent(txErrEvent);
				if (
					!reqPrevented &&
					!txErrEvent.defaultPrevented &&
					!this.#isTerminal()
				) {
					this.#abortInternal(error);
					return;
				}
			}
			if (this.#state === 'committing') {
				if (this.#pendingCount === 0) {
					this.#completeInternal();
				}
				return;
			}
			this.#scheduleAutoCommit();
		});
	}

	#isTerminal(): boolean {
		return this.#state === 'aborted' || this.#state === 'finished';
	}

	#scheduleAutoCommit(): void {
		if (this.#commitScheduled || this.#state !== 'active') return;
		this.#commitScheduled = true;
		setTimeout(() => {
			this.#commitScheduled = false;
			if (this.#state !== 'active') return;
			if (this.#pendingCount > 0) return;
			this.#completeInternal();
		}, 0);
	}

	commit(): void {
		if (this.#state !== 'active') {
			throw createDOMException(
				'The transaction is not active.',
				'InvalidStateError',
			);
		}
		this.#state = 'committing';
		queueMicrotask(() => {
			if (this.#state !== 'committing') return;
			if (this.#pendingCount === 0) {
				this.#completeInternal();
			}
		});
	}

	abort(): void {
		if (this.#state === 'finished' || this.#state === 'aborted') {
			throw createDOMException(
				'The transaction has already finished.',
				'InvalidStateError',
			);
		}
		this.#abortInternal(
			createDOMException('The transaction was aborted.', 'AbortError'),
		);
	}

	#completeInternal(): void {
		if (this.#state === 'finished' || this.#state === 'aborted') return;
		this.#state = 'finished';
		this.dispatchEvent(new VirtualEvent('complete'));
	}

	#abortInternal(error: Error): void {
		if (this.#state === 'aborted' || this.#state === 'finished') return;
		this.#state = 'aborted';
		this.#error = error;
		if (this.#rollbackStores !== null) {
			if (this.#createdStores !== null) {
				for (const name of this.#createdStores) {
					this.#dbData.stores.delete(name);
				}
			}
			for (const [k, v] of this.#rollbackStores.entries()) {
				this.#dbData.stores.set(k, v);
			}
			this.#dbData.version = this.#rollbackVersion;
		}
		queueMicrotask(() => {
			this.dispatchEvent(new VirtualEvent('abort'));
		});
	}
}

export class VirtualIDBDatabase extends VirtualEventTarget {
	readonly #dbData: StoredDatabaseData;
	#closed = false;
	#versionChangeTx: VirtualIDBTransaction | null = null;
	onabort: ((ev: VirtualEvent) => void) | null = null;
	onclose: ((ev: VirtualEvent) => void) | null = null;
	onerror: ((ev: VirtualEvent) => void) | null = null;
	onversionchange: ((ev: VirtualIDBVersionChangeEvent) => void) | null = null;

	constructor(dbData: StoredDatabaseData) {
		super();
		this.#dbData = dbData;
		this.#dbData.connections.add(this);
	}

	get name(): string {
		return this.#dbData.name;
	}

	get version(): number {
		return this.#dbData.version;
	}

	get objectStoreNames(): VirtualDOMStringList {
		return new VirtualDOMStringList(this.#dbData.stores.keys());
	}

	/** @internal */
	get _isClosed(): boolean {
		return this.#closed;
	}

	/** @internal */
	_setVersionChangeTransaction(tx: VirtualIDBTransaction | null): void {
		this.#versionChangeTx = tx;
	}

	createObjectStore(
		name: string,
		options?: { keyPath?: string | string[] | null; autoIncrement?: boolean },
	): VirtualIDBObjectStore {
		if (!this.#versionChangeTx) {
			throw createDOMException(
				'createObjectStore can only be called during a versionchange transaction.',
				'InvalidStateError',
			);
		}
		const storeName = String(name);
		if (this.#dbData.stores.has(storeName)) {
			throw createDOMException(
				`An object store with the name "${storeName}" already exists.`,
				'ConstraintError',
			);
		}
		const rawKeyPath = options?.keyPath;
		const keyPath =
			rawKeyPath === undefined || rawKeyPath === null
				? null
				: Array.isArray(rawKeyPath)
					? toStringArray(rawKeyPath)
					: String(rawKeyPath);
		if (Array.isArray(keyPath) && keyPath.length === 0) {
			throw createDOMException(
				'The keyPath argument must not be an empty sequence.',
				'SyntaxError',
			);
		}
		const autoIncrement = Boolean(options?.autoIncrement);
		if (autoIncrement && (keyPath === '' || Array.isArray(keyPath))) {
			throw createDOMException(
				'autoIncrement cannot be combined with an empty or array keyPath.',
				'InvalidAccessError',
			);
		}
		const storeData: StoredObjectStoreData = {
			name: storeName,
			keyPath,
			autoIncrement,
			keyGenerator: 1,
			records: [],
			indexes: new Map(),
		};
		this.#versionChangeTx._recordCreatedStore(storeName);
		this.#dbData.stores.set(storeName, storeData);
		return new VirtualIDBObjectStore(this.#versionChangeTx, storeData);
	}

	deleteObjectStore(name: string): void {
		if (!this.#versionChangeTx) {
			throw createDOMException(
				'deleteObjectStore can only be called during a versionchange transaction.',
				'InvalidStateError',
			);
		}
		const storeName = String(name);
		if (!this.#dbData.stores.has(storeName)) {
			throw createDOMException(
				`The object store "${storeName}" was not found.`,
				'NotFoundError',
			);
		}
		this.#versionChangeTx._ensureStoreSnapshot(storeName);
		this.#dbData.stores.delete(storeName);
	}

	transaction(
		storeNames: string | Iterable<string>,
		mode: 'readonly' | 'readwrite' = 'readonly',
		options?: { durability?: VirtualIDBTransactionDurability },
	): VirtualIDBTransaction {
		if (this.#closed) {
			throw createDOMException(
				'The database connection is closing.',
				'InvalidStateError',
			);
		}
		if (this.#versionChangeTx) {
			throw createDOMException(
				'A versionchange transaction is running.',
				'InvalidStateError',
			);
		}
		const modeStr = String(mode);
		if (modeStr !== 'readonly' && modeStr !== 'readwrite') {
			throw new TypeError(`Invalid transaction mode: ${modeStr}`);
		}
		const names =
			typeof storeNames === 'string'
				? [storeNames]
				: Array.isArray(storeNames)
					? storeNames.slice()
					: Array.from(storeNames);
		if (names.length === 0) {
			throw createDOMException(
				'Transaction storeNames must not be empty.',
				'InvalidAccessError',
			);
		}
		for (const n of names) {
			if (!this.#dbData.stores.has(n)) {
				throw createDOMException(
					`One of the specified object stores ("${n}") was not found.`,
					'NotFoundError',
				);
			}
		}
		return new VirtualIDBTransaction(
			this,
			this.#dbData,
			names,
			modeStr,
			options?.durability ?? 'default',
		);
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#dbData.connections.delete(this);
		if (
			this.#dbData.connections.size === 0 &&
			this.#dbData.waiters.length > 0
		) {
			const nextWaiter = this.#dbData.waiters.shift();
			if (nextWaiter) {
				queueMicrotask(nextWaiter);
			}
		}
	}
}

/** Shared origin-keyed storage registry for VirtualIDBFactory instances. */
export class IDBOriginRegistry {
	readonly #origins = new Map<string, Map<string, StoredDatabaseData>>();

	getOriginMap(origin: string): Map<string, StoredDatabaseData> {
		const norm = normalizeOrigin(origin);
		let map = this.#origins.get(norm);
		if (!map) {
			map = new Map();
			this.#origins.set(norm, map);
		}
		return map;
	}

	clearOrigin(origin: string): void {
		this.#origins.delete(normalizeOrigin(origin));
	}
}

export class VirtualIDBFactory {
	get [Symbol.toStringTag](): string {
		return 'IDBFactory';
	}

	readonly origin: string;
	readonly #registry: IDBOriginRegistry;

	constructor(
		origin = 'https://example.invalid',
		registry?: IDBOriginRegistry,
	) {
		this.origin = normalizeOrigin(origin);
		this.#registry = registry ?? new IDBOriginRegistry();
	}

	open(name: string, version?: number): VirtualIDBOpenDBRequest {
		const dbName = String(name);
		if (version !== undefined) {
			if (
				typeof version !== 'number' ||
				!Number.isFinite(version) ||
				!Number.isInteger(version) ||
				version < 1
			) {
				throw new TypeError('Database version must be a positive integer.');
			}
		}

		const req = new VirtualIDBOpenDBRequest();
		const runOpen = (): void => {
			const originMap = this.#registry.getOriginMap(this.origin);
			const existing = originMap.get(dbName);
			const oldVersion = existing ? existing.version : 0;
			const targetVersion =
				version !== undefined ? version : existing ? existing.version : 1;

			if (existing && targetVersion < existing.version) {
				req._reject(
					createDOMException(
						`The requested version (${targetVersion}) is less than the existing version (${existing.version}).`,
						'VersionError',
					),
				);
				return;
			}

			let dbData = existing;
			let created = false;
			if (!dbData) {
				dbData = {
					name: dbName,
					version: 0,
					stores: new Map(),
					connections: new Set(),
					waiters: [],
				};
				originMap.set(dbName, dbData);
				created = true;
			}

			const needsUpgrade = targetVersion > oldVersion;
			if (needsUpgrade && dbData.connections.size > 0) {
				for (const conn of Array.from(dbData.connections)) {
					conn.dispatchEvent(
						new VirtualIDBVersionChangeEvent('versionchange', {
							oldVersion,
							newVersion: targetVersion,
						}),
					);
				}
				if (dbData.connections.size > 0) {
					req.dispatchEvent(
						new VirtualIDBVersionChangeEvent('blocked', {
							oldVersion,
							newVersion: targetVersion,
						}),
					);
					if (dbData.connections.size > 0) {
						dbData.waiters.push(runOpen);
						return;
					}
				}
			}

			const db = new VirtualIDBDatabase(dbData);

			if (!needsUpgrade) {
				req._resolve(db);
				return;
			}

			dbData.version = targetVersion;
			const tx = new VirtualIDBTransaction(
				db,
				dbData,
				dbData.stores.keys(),
				'versionchange',
			);
			db._setVersionChangeTransaction(tx);
			req.transaction = tx;

			const cleanupResultProp = (): void => {
				try {
					delete (req as unknown as Record<string, unknown>).result;
				} catch {
					// Ignore if already deleted.
				}
			};

			// Keep req.result bound to db until the versionchange transaction finishes.
			Object.defineProperty(req, 'result', {
				configurable: true,
				get: () => db,
			});

			let settled = false;
			tx.addEventListener('complete', () => {
				settled = true;
				cleanupResultProp();
				db._setVersionChangeTransaction(null);
				req.transaction = null;
				req._resolve(db);
			});

			tx.addEventListener('abort', () => {
				settled = true;
				cleanupResultProp();
				db._setVersionChangeTransaction(null);
				req.transaction = null;
				db.close();
				if (created) {
					originMap.delete(dbName);
				} else {
					dbData.version = oldVersion;
				}
				req._reject(
					tx.error ??
						createDOMException(
							'The upgrade transaction was aborted.',
							'AbortError',
						),
				);
			});

			try {
				req.dispatchEvent(
					new VirtualIDBVersionChangeEvent('upgradeneeded', {
						oldVersion,
						newVersion: targetVersion,
					}),
				);
			} catch (err) {
				if (!settled) {
					cleanupResultProp();
					try {
						tx.abort();
					} catch {
						// Ignore if already aborted/finished.
					}
				}
				throw err;
			}
		};
		queueMicrotask(runOpen);

		return req;
	}

	deleteDatabase(name: string): VirtualIDBOpenDBRequest {
		const dbName = String(name);
		const req = new VirtualIDBOpenDBRequest();
		const runDelete = (): void => {
			const originMap = this.#registry.getOriginMap(this.origin);
			const existing = originMap.get(dbName);
			const oldVersion = existing ? existing.version : 0;
			if (existing) {
				for (const conn of Array.from(existing.connections)) {
					conn.dispatchEvent(
						new VirtualIDBVersionChangeEvent('versionchange', {
							oldVersion,
							newVersion: null,
						}),
					);
				}
				if (existing.connections.size > 0) {
					req.dispatchEvent(
						new VirtualIDBVersionChangeEvent('blocked', {
							oldVersion,
							newVersion: null,
						}),
					);
					if (existing.connections.size > 0) {
						existing.waiters.push(runDelete);
						return;
					}
				}
				originMap.delete(dbName);
				const remaining = existing.waiters.splice(0);
				for (const w of remaining) {
					queueMicrotask(w);
				}
			}
			req._resolve(
				undefined,
				new VirtualIDBVersionChangeEvent('success', {
					oldVersion,
					newVersion: null,
				}),
			);
		};
		queueMicrotask(runDelete);
		return req;
	}

	async databases(): Promise<Array<{ name: string; version: number }>> {
		const originMap = this.#registry.getOriginMap(this.origin);
		const list: Array<{ name: string; version: number }> = [];
		for (const db of originMap.values()) {
			list.push({ name: db.name, version: db.version });
		}
		return list;
	}

	cmp(first: unknown, second: unknown): -1 | 0 | 1 {
		return compareIDBKeys(first, second);
	}
}

// ---------------------------------------------------------------------------
// 2. CacheStorage & Cache (strictly origin-partitioned)
// ---------------------------------------------------------------------------

export interface VirtualCacheQueryOptions {
	ignoreSearch?: boolean;
	ignoreMethod?: boolean;
	ignoreVary?: boolean;
	cacheName?: string;
}

export type VirtualCacheFetch = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response>;

interface StoredCacheEntry {
	request: Request;
	response: Response;
}

function toVirtualRequest(
	input: RequestInfo | URL,
	baseOrigin: string,
): Request {
	if (input instanceof Request) {
		return input.clone();
	}
	if (input instanceof URL) {
		return new Request(input.href);
	}
	const raw = String(input);
	let resolved = raw;
	if (raw.startsWith('https://') || raw.startsWith('http://')) {
		resolved = raw;
	} else {
		try {
			resolved = new URL(raw, baseOrigin).href;
		} catch {
			// Leave as-is for Request constructor to validate.
		}
	}
	return new Request(resolved);
}

function normalizeCacheUrl(url: string, ignoreSearch: boolean): string {
	const prefixLen = url.startsWith('https://')
		? 8
		: url.startsWith('http://')
			? 7
			: 0;
	if (prefixLen > 0 && url.indexOf('#') === -1) {
		const pathStart = url.indexOf('/', prefixLen);
		if (pathStart > prefixLen) {
			let safe = true;
			let qIdx = -1;
			for (let i = prefixLen; i < url.length; i++) {
				const c = url.charCodeAt(i);
				if (
					c <= 32 ||
					c >= 127 ||
					c === 34 || // "
					c === 37 || // %
					c === 39 || // '
					c === 60 || // <
					c === 62 || // >
					c === 92 || // \
					c === 94 || // ^
					c === 96 || // `
					c === 123 || // {
					c === 124 || // |
					c === 125 // }
				) {
					safe = false;
					break;
				}
				if (i < pathStart) {
					// Require lowercase hostname without port (avoids default port / IPv6 / userinfo edge cases).
					if (
						(c >= 65 && c <= 90) ||
						c === 58 ||
						c === 63 ||
						c === 64 ||
						c === 91 ||
						c === 93
					) {
						safe = false;
						break;
					}
				} else if (c === 63) {
					if (qIdx === -1) qIdx = i;
				} else if (
					c === 46 &&
					qIdx === -1 &&
					(url.charCodeAt(i - 1) === 47 || url.charCodeAt(i - 1) === 46)
				) {
					safe = false;
					break;
				}
			}
			if (safe) {
				if (ignoreSearch && qIdx !== -1) return url.slice(0, qIdx);
				return url;
			}
		}
	}
	const parsed = new URL(url);
	parsed.hash = '';
	if (ignoreSearch) {
		parsed.search = '';
	}
	return parsed.href;
}

function varyMatches(
	cachedReq: Request,
	cachedRes: Response,
	incomingReq: Request,
): boolean {
	const vary = cachedRes.headers.get('vary');
	if (!vary) return true;
	const len = vary.length;
	let pos = 0;
	while (pos < len) {
		let comma = vary.indexOf(',', pos);
		if (comma === -1) comma = len;
		let s = pos;
		let e = comma;
		while (s < e) {
			const c = vary.charCodeAt(s);
			if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) {
				break;
			}
			s++;
		}
		while (e > s) {
			const c = vary.charCodeAt(e - 1);
			if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) {
				break;
			}
			e--;
		}
		if (s < e) {
			if (e - s === 1 && vary.charCodeAt(s) === 42) return false;
			const field = vary.slice(s, e).toLowerCase();
			if (cachedReq.headers.get(field) !== incomingReq.headers.get(field)) {
				return false;
			}
		}
		pos = comma + 1;
	}
	return true;
}

function normalizeCacheQueryOptions(
	options?: VirtualCacheQueryOptions,
): VirtualCacheQueryOptions | undefined {
	if (!options) return undefined;
	return {
		ignoreMethod: Boolean(options.ignoreMethod),
		ignoreSearch: Boolean(options.ignoreSearch),
		ignoreVary: Boolean(options.ignoreVary),
	};
}

export class VirtualCache {
	readonly #origin: string;
	readonly #entries: StoredCacheEntry[];
	readonly #fetchFn?: VirtualCacheFetch;

	constructor(
		origin: string,
		entries: StoredCacheEntry[],
		fetchFn?: VirtualCacheFetch,
	) {
		this.#origin = normalizeOrigin(origin);
		this.#entries = entries;
		this.#fetchFn = fetchFn;
	}

	#matches(
		entry: StoredCacheEntry,
		queryReq: Request,
		options?: VirtualCacheQueryOptions,
	): boolean {
		const ignoreMethod = Boolean(options?.ignoreMethod);
		if (!ignoreMethod && queryReq.method !== 'GET') {
			return false;
		}
		if (!ignoreMethod && entry.request.method !== queryReq.method) {
			return false;
		}
		const ignoreSearch = Boolean(options?.ignoreSearch);
		if (
			normalizeCacheUrl(entry.request.url, ignoreSearch) !==
			normalizeCacheUrl(queryReq.url, ignoreSearch)
		) {
			return false;
		}
		if (!options?.ignoreVary) {
			if (!varyMatches(entry.request, entry.response, queryReq)) {
				return false;
			}
		}
		return true;
	}

	async match(
		request: RequestInfo | URL,
		options?: VirtualCacheQueryOptions,
	): Promise<Response | undefined> {
		const matches = await this.matchAll(request, options);
		return matches[0];
	}

	async matchAll(
		request?: RequestInfo | URL,
		options?: VirtualCacheQueryOptions,
	): Promise<Response[]> {
		if (request === undefined) {
			const entries = this.#entries;
			const len = entries.length;
			const out = new Array<Response>(len);
			for (let i = 0; i < len; i++) {
				out[i] = entries[i].response.clone();
			}
			return out;
		}
		const queryReq = toVirtualRequest(request, this.#origin);
		const normalizedOpts = normalizeCacheQueryOptions(options);
		const results: Response[] = [];
		for (const entry of this.#entries) {
			if (this.#matches(entry, queryReq, normalizedOpts)) {
				results.push(entry.response.clone());
			}
		}
		return results;
	}

	async add(request: RequestInfo | URL): Promise<void> {
		await this.addAll([request]);
	}

	async addAll(requests: Iterable<RequestInfo | URL>): Promise<void> {
		if (!this.#fetchFn) {
			throw new TypeError(
				'VirtualCache.add/addAll requires a fetch implementation.',
			);
		}
		const fetchFn = this.#fetchFn;
		const origin = this.#origin;
		const fetchOne = async (req: Request) => {
			const res = await fetchFn(req.clone());
			if (!res.ok) {
				throw new TypeError(
					`Cache.addAll failed for ${req.url} with status ${res.status}.`,
				);
			}
			return { req, res };
		};
		const tasks: Promise<{ req: Request; res: Response }>[] = [];
		if (Array.isArray(requests)) {
			for (let i = 0; i < requests.length; i++) {
				tasks.push(fetchOne(toVirtualRequest(requests[i], origin)));
			}
		} else {
			for (const r of requests) {
				tasks.push(fetchOne(toVirtualRequest(r, origin)));
			}
		}
		const responses = await Promise.all(tasks);
		for (const { req, res } of responses) {
			await this.put(req, res);
		}
	}

	async put(request: RequestInfo | URL, response: Response): Promise<void> {
		const req = toVirtualRequest(request, this.#origin);
		const reqUrl = req.url;
		if (!reqUrl.startsWith('https://') && !reqUrl.startsWith('http://')) {
			const parsedUrl = new URL(reqUrl);
			throw new TypeError(
				`Cache.put does not support scheme: ${parsedUrl.protocol}`,
			);
		}
		if (req.method !== 'GET') {
			throw new TypeError(`Cache.put does not support method: ${req.method}`);
		}
		if (response.status === 206) {
			throw new TypeError('Cache.put does not support 206 Partial Content.');
		}
		const vary = response.headers.get('vary');
		if (vary && hasVaryStar(vary)) {
			throw new TypeError('Cache.put does not support Vary: * responses.');
		}
		const clonedResponse = response.clone();
		const idx = this.#entries.findIndex(
			(e) =>
				e.request.url === req.url &&
				e.request.method === req.method &&
				varyMatches(e.request, e.response, req),
		);
		const entry: StoredCacheEntry = { request: req, response: clonedResponse };
		if (idx !== -1) {
			this.#entries[idx] = entry;
		} else {
			this.#entries.push(entry);
		}
	}

	async delete(
		request: RequestInfo | URL,
		options?: VirtualCacheQueryOptions,
	): Promise<boolean> {
		const queryReq = toVirtualRequest(request, this.#origin);
		const normalizedOpts = normalizeCacheQueryOptions(options);
		let deleted = false;
		for (let i = this.#entries.length - 1; i >= 0; i--) {
			if (this.#matches(this.#entries[i], queryReq, normalizedOpts)) {
				this.#entries.splice(i, 1);
				deleted = true;
			}
		}
		return deleted;
	}

	async keys(
		request?: RequestInfo | URL,
		options?: VirtualCacheQueryOptions,
	): Promise<Request[]> {
		if (request === undefined) {
			const entries = this.#entries;
			const len = entries.length;
			const out = new Array<Request>(len);
			for (let i = 0; i < len; i++) {
				out[i] = entries[i].request.clone();
			}
			return out;
		}
		const queryReq = toVirtualRequest(request, this.#origin);
		const normalizedOpts = normalizeCacheQueryOptions(options);
		const entries = this.#entries;
		const out: Request[] = [];
		for (let i = 0; i < entries.length; i++) {
			const e = entries[i];
			if (this.#matches(e, queryReq, normalizedOpts)) {
				out.push(e.request.clone());
			}
		}
		return out;
	}
}

/** Shared origin-keyed storage registry for VirtualCacheStorage instances. */
export class CacheOriginRegistry {
	readonly #origins = new Map<string, Map<string, StoredCacheEntry[]>>();

	getOriginMap(origin: string): Map<string, StoredCacheEntry[]> {
		const norm = normalizeOrigin(origin);
		let map = this.#origins.get(norm);
		if (!map) {
			map = new Map();
			this.#origins.set(norm, map);
		}
		return map;
	}

	clearOrigin(origin: string): void {
		this.#origins.delete(normalizeOrigin(origin));
	}
}

export class VirtualCacheStorage {
	get [Symbol.toStringTag](): string {
		return 'CacheStorage';
	}

	readonly origin: string;
	readonly #registry: CacheOriginRegistry;
	readonly #fetchFn?: VirtualCacheFetch;

	constructor(
		origin = 'https://example.invalid',
		options?: { registry?: CacheOriginRegistry; fetch?: VirtualCacheFetch },
	) {
		this.origin = normalizeOrigin(origin);
		this.#registry = options?.registry ?? new CacheOriginRegistry();
		this.#fetchFn = options?.fetch;
	}

	async match(
		request: RequestInfo | URL,
		options?: VirtualCacheQueryOptions,
	): Promise<Response | undefined> {
		const originMap = this.#registry.getOriginMap(this.origin);
		const cacheName = options?.cacheName;
		const normalizedOpts = normalizeCacheQueryOptions(options);
		if (cacheName !== undefined) {
			const entries = originMap.get(cacheName);
			if (!entries) return undefined;
			const cache = new VirtualCache(this.origin, entries, this.#fetchFn);
			return cache.match(request, normalizedOpts);
		}
		for (const entries of originMap.values()) {
			const cache = new VirtualCache(this.origin, entries, this.#fetchFn);
			const hit = await cache.match(request, normalizedOpts);
			if (hit) return hit;
		}
		return undefined;
	}

	async has(cacheName: string): Promise<boolean> {
		return this.#registry.getOriginMap(this.origin).has(String(cacheName));
	}

	async open(cacheName: string): Promise<VirtualCache> {
		const name = String(cacheName);
		const originMap = this.#registry.getOriginMap(this.origin);
		let entries = originMap.get(name);
		if (!entries) {
			entries = [];
			originMap.set(name, entries);
		}
		return new VirtualCache(this.origin, entries, this.#fetchFn);
	}

	async delete(cacheName: string): Promise<boolean> {
		return this.#registry.getOriginMap(this.origin).delete(String(cacheName));
	}

	async keys(): Promise<string[]> {
		const map = this.#registry.getOriginMap(this.origin);
		const out = new Array<string>(map.size);
		let idx = 0;
		for (const key of map.keys()) {
			out[idx++] = key;
		}
		return out;
	}
}

// ---------------------------------------------------------------------------
// 3. CookieStore & CookieChangeEvent (backed by VirtualCookieJar)
// ---------------------------------------------------------------------------

export interface VirtualCookieListItem {
	name: string;
	value: string;
	domain: string | null;
	path: string;
	expires: number | null;
	secure: boolean;
	sameSite: 'strict' | 'lax' | 'none';
}

export interface VirtualCookieInit {
	name: string;
	value: string;
	domain?: string | null;
	path?: string;
	expires?: number | Date | null;
	sameSite?: 'strict' | 'lax' | 'none';
}

export class VirtualCookieChangeEvent extends VirtualEvent {
	readonly changed: ReadonlyArray<VirtualCookieListItem>;
	readonly deleted: ReadonlyArray<VirtualCookieListItem>;

	constructor(
		type: string,
		init?: {
			changed?: VirtualCookieListItem[];
			deleted?: VirtualCookieListItem[];
		},
	) {
		super(type);
		this.changed = Object.freeze((init?.changed ?? []).slice());
		this.deleted = Object.freeze((init?.deleted ?? []).slice());
	}
}

function toCookieListItem(cookie: StoredCookie): VirtualCookieListItem {
	const rawSameSite: string = cookie.sameSite;
	let sameSite: 'strict' | 'lax' | 'none';
	switch (rawSameSite) {
		case 'lax':
		case 'Lax':
			sameSite = 'lax';
			break;
		case 'strict':
		case 'Strict':
			sameSite = 'strict';
			break;
		case 'none':
		case 'None':
			sameSite = 'none';
			break;
		default:
			sameSite = rawSameSite.toLowerCase() as 'strict' | 'lax' | 'none';
			break;
	}
	return {
		name: cookie.name,
		value: cookie.value,
		domain: cookie.domain || null,
		path: cookie.path || '/',
		expires: cookie.expires,
		secure: cookie.secure,
		sameSite,
	};
}

function cookieMatchesUrl(cookie: StoredCookie, url: URL): boolean {
	if (cookie.httpOnly) return false;
	if (cookie.secure && url.protocol !== 'https:') return false;
	const host = url.hostname;
	if (cookie.domain !== host) {
		const lowerDomain = cookie.domain.toLowerCase();
		const domain =
			lowerDomain.charCodeAt(0) === 46 ? lowerDomain.slice(1) : lowerDomain;
		if (
			host !== domain &&
			(host.length <= domain.length ||
				host.charCodeAt(host.length - domain.length - 1) !== 46 ||
				!host.endsWith(domain))
		)
			return false;
	}
	const pathname = url.pathname || '/';
	if (pathname === cookie.path) return true;
	if (pathname.startsWith(cookie.path)) {
		if (cookie.path.endsWith('/')) return true;
		if (pathname[cookie.path.length] === '/') return true;
	}
	return false;
}

export class VirtualCookieStore extends VirtualEventTarget {
	get [Symbol.toStringTag](): string {
		return 'CookieStore';
	}

	readonly #url: URL;
	readonly #jar: VirtualCookieJar;
	onchange: ((ev: VirtualCookieChangeEvent) => void) | null = null;

	constructor(url = 'https://example.invalid/', jar?: VirtualCookieJar) {
		super();
		this.#url = new URL(url);
		this.#jar = jar ?? new VirtualCookieJar();
	}

	#resolveQueryUrl(urlOption?: string): URL {
		if (!urlOption) return this.#url;
		const resolved = new URL(urlOption, this.#url.href);
		if (resolved.origin !== this.#url.origin) {
			throw new TypeError(
				'CookieStore query URL must match the document origin.',
			);
		}
		return resolved;
	}

	async get(
		nameOrOptions?: string | { name?: string; url?: string },
	): Promise<VirtualCookieListItem | null> {
		const list = await this.getAll(nameOrOptions);
		return list[0] ?? null;
	}

	async getAll(
		nameOrOptions?: string | { name?: string; url?: string },
	): Promise<VirtualCookieListItem[]> {
		const opts =
			typeof nameOrOptions === 'string'
				? { name: nameOrOptions }
				: (nameOrOptions ?? {});
		const targetUrl = this.#resolveQueryUrl(opts.url);
		const rawName = opts.name;
		const targetName = rawName !== undefined ? String(rawName) : undefined;
		const all = this.#jar.list();
		const out: VirtualCookieListItem[] = [];
		for (let i = 0; i < all.length; i++) {
			const cookie = all[i];
			if (!cookieMatchesUrl(cookie, targetUrl)) continue;
			if (targetName !== undefined && cookie.name !== targetName) continue;
			out.push(toCookieListItem(cookie));
		}
		return out;
	}

	async set(
		nameOrOptions: string | VirtualCookieInit,
		value?: string,
	): Promise<void> {
		const opts: VirtualCookieInit =
			typeof nameOrOptions === 'string'
				? { name: nameOrOptions, value: value ?? '' }
				: nameOrOptions;
		const name = String(opts.name ?? '');
		if (!name) {
			throw new TypeError('Cookie name must not be empty.');
		}
		const val = String(opts.value ?? '');
		const path = opts.path ?? '/';
		const domain = opts.domain;
		const expires = opts.expires;
		const sameSite = opts.sameSite;
		let header = `${name}=${val}; Path=${path}`;
		if (domain) {
			header += `; Domain=${domain}`;
		}
		if (expires !== undefined && expires !== null) {
			const ts = expires instanceof Date ? expires.getTime() : Number(expires);
			if (Number.isFinite(ts) && Math.abs(ts) <= 8.64e15) {
				header += `; Expires=${cachedUtcString(ts)}`;
			}
		}
		if (sameSite) {
			const raw: string = sameSite;
			let cap: string;
			switch (raw) {
				case 'lax':
				case 'Lax':
					cap = 'Lax';
					break;
				case 'strict':
				case 'Strict':
					cap = 'Strict';
					break;
				case 'none':
				case 'None':
					cap = 'None';
					break;
				default:
					cap = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
			}
			header += `; SameSite=${cap}`;
		}
		if (this.#url.protocol === 'https:') {
			header += '; Secure';
		}

		this.#jar.setCookie(header, this.#url, false);

		const updated = await this.get(name);
		if (updated) {
			this.dispatchEvent(
				new VirtualCookieChangeEvent('change', { changed: [updated] }),
			);
		}
	}

	async delete(
		nameOrOptions:
			string | { name: string; domain?: string | null; path?: string },
	): Promise<void> {
		const opts =
			typeof nameOrOptions === 'string'
				? { name: nameOrOptions }
				: nameOrOptions;
		const name = String(opts.name);
		const existing = await this.get(name);
		let header = `${name}=; Max-Age=0; Path=${opts.path ?? existing?.path ?? '/'}`;
		const dom = opts.domain ?? existing?.domain;
		if (dom) {
			header += `; Domain=${dom}`;
		}
		this.#jar.setCookie(header, this.#url, false);

		if (existing) {
			this.dispatchEvent(
				new VirtualCookieChangeEvent('change', { deleted: [existing] }),
			);
		}
	}
}

// ---------------------------------------------------------------------------
// 4. Permissions & PermissionStatus
// ---------------------------------------------------------------------------

export type VirtualPermissionState = 'granted' | 'denied' | 'prompt';

export interface VirtualPermissionDescriptor {
	name: string;
	[key: string]: unknown;
}

export class VirtualPermissionStatus extends VirtualEventTarget {
	readonly name: string;
	#state: VirtualPermissionState;
	onchange: ((ev: VirtualEvent) => void) | null = null;

	constructor(name: string, state: VirtualPermissionState) {
		super();
		this.name = name;
		this.#state = state;
	}

	get state(): VirtualPermissionState {
		return this.#state;
	}

	/** @internal */
	_updateState(next: VirtualPermissionState): void {
		if (this.#state === next) return;
		this.#state = next;
		this.dispatchEvent(new VirtualEvent('change'));
	}
}

function isKnownPermissionName(name: string): boolean {
	switch (name) {
		case 'geolocation':
		case 'notifications':
		case 'push':
		case 'midi':
		case 'camera':
		case 'microphone':
		case 'speaker-selection':
		case 'device-info':
		case 'background-fetch':
		case 'background-sync':
		case 'bluetooth':
		case 'persistent-storage':
		case 'ambient-light-sensor':
		case 'accelerometer':
		case 'gyroscope':
		case 'magnetometer':
		case 'clipboard-read':
		case 'clipboard-write':
		case 'display-capture':
		case 'nfc':
		case 'screen-wake-lock':
		case 'window-management':
		case 'window-placement':
		case 'local-fonts':
		case 'storage-access':
		case 'top-level-storage-access':
		case 'captured-surface-control':
		case 'keyboard-lock':
		case 'pointer-lock':
		case 'idle-detection':
		case 'periodic-background-sync':
		case 'payment-handler':
			return true;
		default:
			return false;
	}
}

export class VirtualPermissions {
	readonly origin: string;
	readonly #states = new Map<string, VirtualPermissionState>();
	readonly #statuses = new Map<string, Set<VirtualPermissionStatus>>();
	readonly #defaultState: VirtualPermissionState;

	constructor(
		origin = 'https://example.invalid',
		options?: {
			initialStates?: Record<string, VirtualPermissionState>;
			defaultState?: VirtualPermissionState;
		},
	) {
		this.origin = normalizeOrigin(origin);
		this.#defaultState = options?.defaultState ?? 'prompt';
		const initialStates = options?.initialStates;
		if (initialStates) {
			for (const k in initialStates) {
				if (Object.prototype.hasOwnProperty.call(initialStates, k)) {
					this.#states.set(k, initialStates[k]);
				}
			}
		}
	}

	async query(
		descriptor: VirtualPermissionDescriptor,
	): Promise<VirtualPermissionStatus> {
		const name = descriptor ? descriptor.name : undefined;
		if (typeof name !== 'string' || !name) {
			throw new TypeError('PermissionDescriptor.name is required.');
		}
		if (!isKnownPermissionName(name) && !this.#states.has(name)) {
			throw new TypeError(
				`The provided value '${name}' is not a valid enum value of type PermissionName.`,
			);
		}
		const state = this.#states.get(name) ?? this.#defaultState;
		const status = new VirtualPermissionStatus(name, state);
		let set = this.#statuses.get(name);
		if (!set) {
			set = new Set();
			this.#statuses.set(name, set);
		}
		set.add(status);
		return status;
	}

	async request(
		descriptor: VirtualPermissionDescriptor,
	): Promise<VirtualPermissionStatus> {
		return this.query(descriptor);
	}

	async requestAll(
		descriptors: Iterable<VirtualPermissionDescriptor>,
	): Promise<VirtualPermissionStatus[]> {
		const results: VirtualPermissionStatus[] = [];
		for (const desc of descriptors) {
			results.push(await this.query(desc));
		}
		return results;
	}

	/** Updates a permission state for this origin and notifies live PermissionStatus instances. */
	setPermission(name: string, state: VirtualPermissionState): void {
		this.#states.set(name, state);
		const set = this.#statuses.get(name);
		if (set) {
			for (const status of set) {
				status._updateState(state);
			}
		}
	}
}

// ---------------------------------------------------------------------------
// 5. LockManager & Lock (origin-partitioned exclusive/shared FIFO queuing)
// ---------------------------------------------------------------------------

export type VirtualLockMode = 'exclusive' | 'shared';

export interface VirtualLockOptions {
	mode?: VirtualLockMode;
	ifAvailable?: boolean;
	steal?: boolean;
	signal?: AbortSignal;
}

export interface VirtualLockInfo {
	name: string;
	mode: VirtualLockMode;
	clientId: string;
}

export interface VirtualLockManagerSnapshot {
	held: VirtualLockInfo[];
	pending: VirtualLockInfo[];
}

export class VirtualLock {
	readonly name: string;
	readonly mode: VirtualLockMode;

	constructor(name: string, mode: VirtualLockMode) {
		this.name = name;
		this.mode = mode;
	}
}

interface HeldLockEntry {
	id: number;
	name: string;
	mode: VirtualLockMode;
	clientId: string;
}

interface PendingLockEntry {
	id: number;
	name: string;
	mode: VirtualLockMode;
	clientId: string;
	grant: () => void;
	abort: (reason: unknown) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
}

interface OriginLockState {
	nextId: number;
	held: HeldLockEntry[];
	pending: PendingLockEntry[];
}

/** Shared origin-keyed registry for VirtualLockManager instances. */
export class LockOriginRegistry {
	readonly #origins = new Map<string, OriginLockState>();

	getOriginState(origin: string): OriginLockState {
		const norm = normalizeOrigin(origin);
		let state = this.#origins.get(norm);
		if (!state) {
			state = { nextId: 1, held: [], pending: [] };
			this.#origins.set(norm, state);
		}
		return state;
	}
}

const LOCK_CLIENT_NONCE = Math.random().toString(36).slice(2, 8);
let lockClientSeq = 0;

export class VirtualLockManager {
	get [Symbol.toStringTag](): string {
		return 'LockManager';
	}

	readonly origin: string;
	readonly clientId: string;
	readonly #registry: LockOriginRegistry;

	constructor(
		origin = 'https://example.invalid',
		options?: { registry?: LockOriginRegistry; clientId?: string },
	) {
		this.origin = normalizeOrigin(origin);
		this.#registry = options?.registry ?? new LockOriginRegistry();
		this.clientId =
			options?.clientId ??
			`client-${LOCK_CLIENT_NONCE}-${(++lockClientSeq).toString(36)}`;
	}

	#isLockCompatible(
		held: OriginLockState['held'],
		name: string,
		mode: VirtualLockMode,
	): boolean {
		for (let i = 0; i < held.length; i++) {
			const h = held[i];
			if (h.name === name && (mode === 'exclusive' || h.mode === 'exclusive')) {
				return false;
			}
		}
		return true;
	}

	#canGrant(
		state: OriginLockState,
		name: string,
		mode: VirtualLockMode,
		ignorePending: boolean,
	): boolean {
		if (!this.#isLockCompatible(state.held, name, mode)) return false;
		if (!ignorePending) {
			const pending = state.pending;
			for (let i = 0; i < pending.length; i++) {
				if (pending[i].name === name) return false;
			}
		}
		return true;
	}

	#processQueue(state: OriginLockState, name: string): void {
		let idx = 0;
		while (idx < state.pending.length) {
			const req = state.pending[idx];
			if (req.name !== name) {
				idx++;
				continue;
			}
			// Check compatibility with currently held locks on this resource.
			if (!this.#isLockCompatible(state.held, name, req.mode)) {
				// FIFO: do not let later requests for the same name jump ahead.
				break;
			}
			state.pending.splice(idx, 1);
			if (req.signal && req.onAbort) {
				req.signal.removeEventListener('abort', req.onAbort);
			}
			req.grant();
		}
	}

	request<T>(
		name: string,
		callback: (lock: VirtualLock | null) => Promise<T> | T,
	): Promise<T>;
	request<T>(
		name: string,
		options: VirtualLockOptions,
		callback: (lock: VirtualLock | null) => Promise<T> | T,
	): Promise<T>;
	request<T>(
		name: string,
		optionsOrCallback:
			VirtualLockOptions | ((lock: VirtualLock | null) => Promise<T> | T),
		maybeCallback?: (lock: VirtualLock | null) => Promise<T> | T,
	): Promise<T> {
		const lockName = String(name);
		const options: VirtualLockOptions =
			typeof optionsOrCallback === 'function' ||
			optionsOrCallback === null ||
			optionsOrCallback === undefined
				? {}
				: optionsOrCallback;
		const callback =
			typeof optionsOrCallback === 'function'
				? optionsOrCallback
				: maybeCallback;

		if (typeof callback !== 'function') {
			return Promise.reject(new TypeError('Lock callback must be a function.'));
		}
		if (lockName.startsWith('-')) {
			return Promise.reject(
				createDOMException(
					'Lock names starting with "-" are reserved.',
					'NotSupportedError',
				),
			);
		}
		const mode = String(options.mode ?? 'exclusive');
		if (mode !== 'exclusive' && mode !== 'shared') {
			return Promise.reject(new TypeError(`Invalid lock mode: ${mode}`));
		}
		const ifAvailable = Boolean(options.ifAvailable);
		const steal = Boolean(options.steal);
		const signal = options.signal;

		if (steal && ifAvailable) {
			return Promise.reject(
				createDOMException(
					'The steal and ifAvailable options cannot be used together.',
					'NotSupportedError',
				),
			);
		}
		if (steal && mode !== 'exclusive') {
			return Promise.reject(
				createDOMException(
					'The steal option may only be used with exclusive locks.',
					'NotSupportedError',
				),
			);
		}
		if (signal && (steal || ifAvailable)) {
			return Promise.reject(
				createDOMException(
					'The signal option cannot be combined with steal or ifAvailable.',
					'NotSupportedError',
				),
			);
		}
		if (signal?.aborted) {
			return Promise.reject(
				signal.reason ??
					createDOMException('The lock request was aborted.', 'AbortError'),
			);
		}

		const state = this.#registry.getOriginState(this.origin);

		if (steal) {
			state.held = state.held.filter((h) => h.name !== lockName);
		}

		const runWithLock = (heldEntry: HeldLockEntry): Promise<T> => {
			const lock = new VirtualLock(heldEntry.name, heldEntry.mode);
			return Promise.resolve()
				.then(() => callback(lock))
				.finally(() => {
					const pos = state.held.findIndex((h) => h.id === heldEntry.id);
					if (pos !== -1) {
						state.held.splice(pos, 1);
					}
					this.#processQueue(state, lockName);
				});
		};

		if (this.#canGrant(state, lockName, mode, steal)) {
			const entry: HeldLockEntry = {
				id: state.nextId++,
				name: lockName,
				mode,
				clientId: this.clientId,
			};
			state.held.push(entry);
			return runWithLock(entry);
		}

		if (ifAvailable) {
			return Promise.resolve().then(() => callback(null));
		}

		return new Promise<T>((resolve, reject) => {
			const entryId = state.nextId++;
			const pendingEntry: PendingLockEntry = {
				id: entryId,
				name: lockName,
				mode,
				clientId: this.clientId,
				signal,
				grant: () => {
					const heldEntry: HeldLockEntry = {
						id: entryId,
						name: lockName,
						mode,
						clientId: this.clientId,
					};
					state.held.push(heldEntry);
					runWithLock(heldEntry).then(resolve, reject);
				},
				abort: (reason: unknown) => {
					reject(reason);
				},
			};

			if (signal) {
				const onAbort = () => {
					const idx = state.pending.findIndex((p) => p.id === entryId);
					if (idx !== -1) {
						state.pending.splice(idx, 1);
						signal.removeEventListener('abort', onAbort);
						pendingEntry.abort(
							signal.reason ??
								createDOMException(
									'The lock request was aborted.',
									'AbortError',
								),
						);
						this.#processQueue(state, lockName);
					}
				};
				pendingEntry.onAbort = onAbort;
				signal.addEventListener('abort', onAbort, { once: true });
			}

			state.pending.push(pendingEntry);
		});
	}

	async query(): Promise<VirtualLockManagerSnapshot> {
		const state = this.#registry.getOriginState(this.origin);
		const rawHeld = state.held;
		const held = new Array<VirtualLockInfo>(rawHeld.length);
		for (let i = 0; i < rawHeld.length; i++) {
			const h = rawHeld[i];
			held[i] = { name: h.name, mode: h.mode, clientId: h.clientId };
		}
		const rawPending = state.pending;
		const pending = new Array<VirtualLockInfo>(rawPending.length);
		for (let i = 0; i < rawPending.length; i++) {
			const p = rawPending[i];
			pending[i] = { name: p.name, mode: p.mode, clientId: p.clientId };
		}
		return { held, pending };
	}
}

// ---------------------------------------------------------------------------
// 6. Navigation & NavigationHistoryEntry
// ---------------------------------------------------------------------------

export type VirtualNavigationType = 'push' | 'replace' | 'reload' | 'traverse';

export interface VirtualNavigationResult {
	committed: Promise<VirtualNavigationHistoryEntry>;
	finished: Promise<VirtualNavigationHistoryEntry>;
}

export interface VirtualNavigationTransition {
	readonly navigationType: VirtualNavigationType;
	readonly from: VirtualNavigationHistoryEntry;
	readonly finished: Promise<void>;
}

export interface VirtualNavigationActivation {
	readonly from: VirtualNavigationHistoryEntry | null;
	readonly entry: VirtualNavigationHistoryEntry;
	readonly navigationType: VirtualNavigationType;
}

export class VirtualNavigationHistoryEntry extends VirtualEventTarget {
	readonly id: string;
	readonly key: string;
	readonly url: string | null;
	readonly sameDocument: boolean;
	#index: number;
	#state: unknown;
	ondispose: ((ev: VirtualEvent) => void) | null = null;

	constructor(init: {
		id: string;
		key: string;
		url: string | null;
		index: number;
		sameDocument: boolean;
		state: unknown;
	}) {
		if (!init || typeof init !== 'object') {
			throw new TypeError(
				"Failed to construct 'NavigationHistoryEntry': parameter 1 is not an object.",
			);
		}
		super();
		this.id = init.id;
		this.key = init.key;
		this.url = init.url;
		this.#index = init.index;
		this.sameDocument = init.sameDocument;
		this.#state = cloneValue(init.state);
	}

	get index(): number {
		return this.#index;
	}

	getState(): unknown {
		return cloneValue(this.#state);
	}

	/** @internal */
	_setIndex(nextIndex: number): void {
		this.#index = nextIndex;
	}

	/** @internal */
	_setState(nextState: unknown): void {
		this.#state = cloneValue(nextState);
	}

	/** @internal */
	_dispose(): void {
		this.#index = -1;
		this.dispatchEvent(new VirtualEvent('dispose'));
	}
}

export class VirtualNavigationCurrentEntryChangeEvent extends VirtualEvent {
	readonly navigationType: VirtualNavigationType | null;
	readonly from: VirtualNavigationHistoryEntry;

	constructor(
		type: string,
		init: {
			navigationType: VirtualNavigationType | null;
			from: VirtualNavigationHistoryEntry;
		},
	) {
		const from = init && typeof init === 'object' ? init.from : undefined;
		if (!from) {
			throw new TypeError(
				"Failed to construct 'NavigationCurrentEntryChangeEvent': member 'from' is required.",
			);
		}
		super(type);
		this.navigationType = init.navigationType;
		this.from = from;
	}
}

export class VirtualNavigateEvent extends VirtualEvent {
	readonly navigationType: VirtualNavigationType;
	readonly destination: {
		url: string;
		key: string | null;
		id: string | null;
		index: number;
		sameDocument: boolean;
		getState(): unknown;
	};
	readonly info: unknown;
	readonly canIntercept: boolean;
	readonly userInitiated: boolean;
	readonly hashChange: boolean;
	#interceptHandlers: Array<() => Promise<void> | void> = [];

	constructor(init: {
		navigationType: VirtualNavigationType;
		destination: {
			url: string;
			key: string | null;
			id: string | null;
			index: number;
			sameDocument: boolean;
			getState(): unknown;
		};
		info?: unknown;
		canIntercept?: boolean;
		hashChange?: boolean;
	}) {
		if (!init || typeof init !== 'object') {
			throw new TypeError(
				"Failed to construct 'NavigateEvent': parameter 1 is not an object.",
			);
		}
		super('navigate', { cancelable: true });
		this.navigationType = init.navigationType;
		this.destination = init.destination;
		this.info = init.info;
		this.canIntercept = init.canIntercept ?? true;
		this.userInitiated = false;
		this.hashChange = Boolean(init.hashChange);
	}

	intercept(options?: { handler?: () => Promise<void> | void }): void {
		if (!this.canIntercept) {
			throw createDOMException(
				'Cannot intercept this navigation.',
				'SecurityError',
			);
		}
		const handler = options?.handler;
		if (handler) {
			this.#interceptHandlers.push(handler);
		}
	}

	/** @internal */
	_getHandlers(): Array<() => Promise<void> | void> {
		return this.#interceptHandlers;
	}
}

const NAV_UUID_NONCE = Math.random().toString(36).slice(2, 8);
let navCounter = 0;
function nextNavUuid(): string {
	navCounter += 1;
	return `nav-${NAV_UUID_NONCE}-${navCounter.toString(36)}`;
}

export class VirtualNavigation extends VirtualEventTarget {
	get [Symbol.toStringTag](): string {
		return 'Navigation';
	}

	readonly origin: string;
	readonly #entries: VirtualNavigationHistoryEntry[] = [];
	readonly #onUrlChange?: (
		url: string,
		options?: { replace?: boolean },
	) => void;
	#currentIndex = 0;
	#transition: VirtualNavigationTransition | null = null;
	#activation: VirtualNavigationActivation | null = null;
	onnavigate: ((ev: VirtualNavigateEvent) => void) | null = null;
	onnavigatesuccess: ((ev: VirtualEvent) => void) | null = null;
	onnavigateerror: ((ev: VirtualEvent) => void) | null = null;
	oncurrententrychange:
		((ev: VirtualNavigationCurrentEntryChangeEvent) => void) | null = null;

	constructor(
		initialUrl = 'https://example.invalid/',
		onUrlChange?: (url: string, options?: { replace?: boolean }) => void,
	) {
		super();
		const parsed = new URL(initialUrl);
		this.origin = parsed.origin;
		this.#onUrlChange = onUrlChange;
		const initialEntry = new VirtualNavigationHistoryEntry({
			id: nextNavUuid(),
			key: nextNavUuid(),
			url: parsed.href,
			index: 0,
			sameDocument: true,
			state: undefined,
		});
		this.#entries.push(initialEntry);
		this.#activation = {
			from: null,
			entry: initialEntry,
			navigationType: 'push',
		};
	}

	entries(): VirtualNavigationHistoryEntry[] {
		return this.#entries.slice();
	}

	get currentEntry(): VirtualNavigationHistoryEntry | null {
		return this.#entries[this.#currentIndex] ?? null;
	}

	get canGoBack(): boolean {
		return this.#currentIndex > 0;
	}

	get canGoForward(): boolean {
		return this.#currentIndex < this.#entries.length - 1;
	}

	get transition(): VirtualNavigationTransition | null {
		return this.#transition;
	}

	get activation(): VirtualNavigationActivation | null {
		return this.#activation;
	}

	updateCurrentEntry(options: { state: unknown }): void {
		const current = this.currentEntry;
		if (!current) {
			throw createDOMException(
				'No current navigation entry.',
				'InvalidStateError',
			);
		}
		current._setState(options?.state);
		this.dispatchEvent(
			new VirtualNavigationCurrentEntryChangeEvent('currententrychange', {
				navigationType: null,
				from: current,
			}),
		);
	}

	navigate(
		url: string,
		options?: {
			state?: unknown;
			history?: 'auto' | 'push' | 'replace';
			info?: unknown;
		},
	): VirtualNavigationResult {
		const current = this.currentEntry!;
		const baseUrl = current.url ?? `${this.origin}/`;
		const base = new URL(baseUrl);
		const resolved = new URL(url, base);
		const sameOrigin = resolved.origin === this.origin;
		const historyMode = options?.history ?? 'auto';
		const navType: VirtualNavigationType =
			historyMode === 'replace' ? 'replace' : 'push';
		const stateClone = cloneValue(options?.state);

		const navEvent = new VirtualNavigateEvent({
			navigationType: navType,
			destination: {
				url: resolved.href,
				key: navType === 'replace' ? current.key : null,
				id: null,
				index: navType === 'replace' ? this.#currentIndex : -1,
				sameDocument: sameOrigin,
				getState: () => cloneValue(stateClone),
			},
			info: options?.info,
			canIntercept: sameOrigin,
			hashChange:
				sameOrigin &&
				resolved.pathname === base.pathname &&
				resolved.search === base.search &&
				resolved.hash !== base.hash,
		});

		const allowed = this.dispatchEvent(navEvent);
		if (!allowed) {
			const abortErr = createDOMException(
				'Navigation was aborted.',
				'AbortError',
			);
			const rejected = Promise.reject(abortErr);
			rejected.catch(() => {});
			return { committed: rejected, finished: rejected };
		}

		if (!sameOrigin) {
			const secErr = createDOMException(
				'Cross-origin navigation is not permitted in VirtualNavigation.',
				'SecurityError',
			);
			this.dispatchEvent(new VirtualEvent('navigateerror'));
			const rejected = Promise.reject(secErr);
			rejected.catch(() => {});
			return { committed: rejected, finished: rejected };
		}

		const from = current;
		let nextEntry: VirtualNavigationHistoryEntry;

		if (navType === 'replace') {
			nextEntry = new VirtualNavigationHistoryEntry({
				id: nextNavUuid(),
				key: current.key,
				url: resolved.href,
				index: this.#currentIndex,
				sameDocument: true,
				state: stateClone,
			});
			this.#entries[this.#currentIndex] = nextEntry;
			from._dispose();
		} else {
			// Dispose any forward entries when pushing a new entry.
			const removed = this.#entries.splice(this.#currentIndex + 1);
			for (const entry of removed) {
				entry._dispose();
			}
			this.#currentIndex = this.#entries.length;
			nextEntry = new VirtualNavigationHistoryEntry({
				id: nextNavUuid(),
				key: nextNavUuid(),
				url: resolved.href,
				index: this.#currentIndex,
				sameDocument: true,
				state: stateClone,
			});
			this.#entries.push(nextEntry);
		}

		return this.#finalizeNavigation(navType, from, nextEntry, navEvent);
	}

	reload(options?: {
		state?: unknown;
		info?: unknown;
	}): VirtualNavigationResult {
		const current = this.currentEntry!;
		const nextState =
			options && 'state' in options ? options.state : current.getState();

		const navEvent = new VirtualNavigateEvent({
			navigationType: 'reload',
			destination: {
				url: current.url ?? `${this.origin}/`,
				key: current.key,
				id: current.id,
				index: current.index,
				sameDocument: true,
				getState: () => cloneValue(nextState),
			},
			info: options?.info,
			canIntercept: true,
		});

		const allowed = this.dispatchEvent(navEvent);
		if (!allowed) {
			const abortErr = createDOMException(
				'Reload navigation was aborted.',
				'AbortError',
			);
			const rejected = Promise.reject(abortErr);
			rejected.catch(() => {});
			return { committed: rejected, finished: rejected };
		}

		current._setState(nextState);
		return this.#finalizeNavigation('reload', current, current, navEvent);
	}

	traverseTo(
		key: string,
		options?: { info?: unknown },
	): VirtualNavigationResult {
		const targetIdx = this.#entries.findIndex((e) => e.key === key);
		if (targetIdx === -1) {
			const err = createDOMException(
				`No navigation history entry found for key "${key}".`,
				'InvalidStateError',
			);
			const rejected = Promise.reject(err);
			rejected.catch(() => {});
			return { committed: rejected, finished: rejected };
		}
		const from = this.currentEntry!;
		const target = this.#entries[targetIdx];
		if (targetIdx === this.#currentIndex) {
			const resolved = Promise.resolve(target);
			return { committed: resolved, finished: resolved };
		}

		const navEvent = new VirtualNavigateEvent({
			navigationType: 'traverse',
			destination: {
				url: target.url ?? `${this.origin}/`,
				key: target.key,
				id: target.id,
				index: target.index,
				sameDocument: true,
				getState: () => target.getState(),
			},
			info: options?.info,
			canIntercept: true,
		});

		const allowed = this.dispatchEvent(navEvent);
		if (!allowed) {
			const abortErr = createDOMException(
				'Traverse navigation was aborted.',
				'AbortError',
			);
			const rejected = Promise.reject(abortErr);
			rejected.catch(() => {});
			return { committed: rejected, finished: rejected };
		}

		this.#currentIndex = targetIdx;
		return this.#finalizeNavigation('traverse', from, target, navEvent);
	}

	back(options?: { info?: unknown }): VirtualNavigationResult {
		if (!this.canGoBack) {
			const err = createDOMException(
				'Cannot navigate back: already at the first entry.',
				'InvalidStateError',
			);
			const rejected = Promise.reject(err);
			rejected.catch(() => {});
			return { committed: rejected, finished: rejected };
		}
		return this.traverseTo(this.#entries[this.#currentIndex - 1].key, options);
	}

	forward(options?: { info?: unknown }): VirtualNavigationResult {
		if (!this.canGoForward) {
			const err = createDOMException(
				'Cannot navigate forward: already at the last entry.',
				'InvalidStateError',
			);
			const rejected = Promise.reject(err);
			rejected.catch(() => {});
			return { committed: rejected, finished: rejected };
		}
		return this.traverseTo(this.#entries[this.#currentIndex + 1].key, options);
	}

	#finalizeNavigation(
		navigationType: VirtualNavigationType,
		from: VirtualNavigationHistoryEntry,
		target: VirtualNavigationHistoryEntry,
		navEvent: VirtualNavigateEvent,
	): VirtualNavigationResult {
		this.#activation = {
			from,
			entry: target,
			navigationType,
		};
		if (this.#onUrlChange && navigationType !== 'reload' && target.url) {
			try {
				this.#onUrlChange(target.url, {
					replace: navigationType === 'replace',
				});
			} catch {
				// Keep navigation event dispatch resilient if host callback throws.
			}
		}
		this.dispatchEvent(
			new VirtualNavigationCurrentEntryChangeEvent('currententrychange', {
				navigationType,
				from,
			}),
		);

		const committed = Promise.resolve(target);
		const handlers = navEvent._getHandlers();

		const finished = (async () => {
			try {
				for (const handler of handlers) {
					await handler();
				}
				this.dispatchEvent(new VirtualEvent('navigatesuccess'));
				return target;
			} catch (err) {
				this.dispatchEvent(new VirtualEvent('navigateerror'));
				throw err;
			} finally {
				this.#transition = null;
			}
		})();

		this.#transition = {
			navigationType,
			from,
			finished: finished.then(
				() => undefined,
				() => undefined,
			),
		};

		return { committed, finished };
	}
}

// ---------------------------------------------------------------------------
// 7. Worker & SharedWorker (backed by StompRealm or custom isolated hook)
// ---------------------------------------------------------------------------

export class VirtualMessageEvent extends VirtualEvent {
	readonly data: unknown;
	readonly origin: string;
	readonly source: unknown;
	readonly lastEventId: string;
	readonly ports: ReadonlyArray<VirtualMessagePort>;

	constructor(
		type: string,
		init?: {
			data?: unknown;
			origin?: string;
			source?: unknown;
			lastEventId?: string;
			ports?: VirtualMessagePort[];
		},
	) {
		super(type);
		this.data = init?.data;
		this.origin = init?.origin ?? '';
		this.source = init?.source ?? null;
		this.lastEventId = init?.lastEventId ?? '';
		this.ports = Object.freeze((init?.ports ?? []).slice());
	}
}

export class VirtualErrorEvent extends VirtualEvent {
	readonly message: string;
	readonly filename: string;
	readonly error: unknown;

	constructor(
		type: string,
		init?: { message?: string; filename?: string; error?: unknown },
	) {
		super(type);
		this.message = init?.message ?? '';
		this.filename = init?.filename ?? '';
		this.error = init?.error ?? null;
	}
}

export class VirtualMessagePort extends VirtualEventTarget {
	#peer: VirtualMessagePort | null = null;
	#closed = false;
	#started = false;
	#queue: VirtualMessageEvent[] = [];
	#onmessage: ((ev: VirtualMessageEvent) => void) | null = null;
	onmessageerror: ((ev: VirtualMessageEvent) => void) | null = null;

	get onmessage(): ((ev: VirtualMessageEvent) => void) | null {
		return this.#onmessage;
	}

	set onmessage(handler: ((ev: VirtualMessageEvent) => void) | null) {
		this.#onmessage = handler;
		if (handler) {
			this.start();
		}
	}

	/** @internal */
	_entangle(peer: VirtualMessagePort): void {
		this.#peer = peer;
	}

	/** @internal */
	_receive(event: VirtualMessageEvent): void {
		if (this.#closed) return;
		if (!this.#started) {
			this.#queue.push(event);
			return;
		}
		this.dispatchEvent(event);
	}

	postMessage(data: unknown, transferOrOptions?: unknown): void {
		if (this.#closed || !this.#peer) return;
		const cloned = cloneValue(data);
		const rawTransfer = Array.isArray(transferOrOptions)
			? transferOrOptions
			: transferOrOptions !== null &&
				  typeof transferOrOptions === 'object' &&
				  Array.isArray((transferOrOptions as { transfer?: unknown }).transfer)
				? (transferOrOptions as { transfer: readonly unknown[] }).transfer
				: [];
		const ports: VirtualMessagePort[] = [];
		const buffers: ArrayBuffer[] = [];
		for (let i = 0; i < rawTransfer.length; i++) {
			const item = rawTransfer[i];
			if (item instanceof ArrayBuffer) {
				buffers.push(item);
			} else if (
				item !== null &&
				typeof item === 'object' &&
				typeof (item as { postMessage?: unknown }).postMessage === 'function' &&
				(item instanceof VirtualMessagePort ||
					typeof (item as { start?: unknown }).start === 'function' ||
					typeof (item as { close?: unknown }).close === 'function' ||
					'onmessage' in item)
			) {
				ports.push(item as VirtualMessagePort);
			}
		}
		for (let i = 0; i < buffers.length; i++) {
			const buf = buffers[i]!;
			if ((buf as ArrayBuffer & { detached?: boolean }).detached === true)
				continue;
			const transferable = buf as ArrayBuffer & {
				transfer?: (newByteLength?: number) => ArrayBuffer;
			};
			if (typeof transferable.transfer === 'function') {
				transferable.transfer();
			} else if (typeof globalThis.structuredClone === 'function') {
				globalThis.structuredClone(buf, { transfer: [buf] });
			}
		}
		const target = this.#peer;
		const deliver = () => {
			if (this.#closed) return;
			target._receive(
				new VirtualMessageEvent(
					'message',
					ports.length > 0 ? { data: cloned, ports } : { data: cloned },
				),
			);
		};
		if (typeof setTimeout === 'function') {
			setTimeout(deliver, 0);
		} else {
			queueMicrotask(deliver);
		}
	}

	start(): void {
		if (this.#started || this.#closed) return;
		this.#started = true;
		const pending = this.#queue.splice(0);
		for (const ev of pending) {
			if (this.#closed) break;
			this.dispatchEvent(ev);
		}
	}

	close(): void {
		this.#closed = true;
		this.#queue = [];
		this.#peer = null;
	}
}

export function createVirtualMessageChannel(): {
	port1: VirtualMessagePort;
	port2: VirtualMessagePort;
} {
	const port1 = new VirtualMessagePort();
	const port2 = new VirtualMessagePort();
	port1._entangle(port2);
	port2._entangle(port1);
	return { port1, port2 };
}

export interface VirtualWorkerExecutorContext {
	readonly scriptURL: string;
	readonly origin: string;
	readonly name: string;
	postMessage(data: unknown): void;
	onMessage(handler: (data: unknown) => void): void;
	close(): void;
}

export interface VirtualWorkerExecutorHandle {
	terminate(): void;
}

export type VirtualWorkerExecutor = (
	context: VirtualWorkerExecutorContext,
) =>
	| VirtualWorkerExecutorHandle
	| void
	| Promise<VirtualWorkerExecutorHandle | void>;

export interface VirtualWorkerOptions {
	name?: string;
	type?: 'classic' | 'module';
	/** Virtual origin of the creator document/worker. */
	origin?: string;
	/** Inline worker source code (bypasses scriptLoader/fetch when provided). */
	scriptSource?: string;
	/** Custom loader returning worker source text for a resolved script URL. */
	scriptLoader?: (url: string) => string | Promise<string>;
	/** Optional synchronous loader used by self.importScripts() inside VirtualWorker. */
	syncScriptLoader?: (url: string) => string;
	/** Synchronous resolver for blob: URLs so immediate URL.revokeObjectURL() after new Worker(blobUrl) still loads. */
	resolveBlobUrl?: (url: string) => Blob | undefined;
	/** Snapshot of creator window.navigator fields to expose as self.navigator inside the worker. */
	navigatorSnapshot?: Record<string, unknown>;
	/** Proxied fetch function to wire into the worker StompRealm's network adapter. */
	fetchFn?: typeof fetch;
	/** Custom isolated execution hook instead of the default StompRealm backend. */
	executor?: VirtualWorkerExecutor;
	/** Extra options forwarded to the backing StompRealm. */
	realmOptions?: Omit<StompRealmOptions, 'origin' | 'url'>;
}

// ---------------------------------------------------------------------------
// Structured-clone / binary-safe string codec for cross-realm worker messages
// Handles undefined, NaN/Inf/-Inf/-0, BigInt, Date, RegExp, ArrayBuffer,
// TypedArrays/DataView, Map, Set, Array, plain objects, and cyclic graphs.
// ---------------------------------------------------------------------------

const STRUCTURED_MSG_CODEC_SOURCE = `
(function createStructuredMsgCodec() {
	const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
	const B64_LUT = new Uint8Array(128);
	const B64_PAIR = new Array(4096);
	for (let i = 0; i < B64_CHARS.length; i++) B64_LUT[B64_CHARS.charCodeAt(i)] = i;
	for (let i = 0; i < 64; i++) {
		const ch = B64_CHARS[i];
		const base = i << 6;
		for (let j = 0; j < 64; j++) B64_PAIR[base + j] = ch + B64_CHARS[j];
	}
	const hasBtoa = typeof btoa === 'function';
	function bytesToBase64(bytes) {
		const len = bytes.length;
		if (hasBtoa && len >= 192) {
			let bin = '';
			for (let i = 0; i < len; i += 8192) {
				const end = i + 8192 < len ? i + 8192 : len;
				bin += String.fromCharCode.apply(null, bytes.subarray(i, end));
			}
			return btoa(bin);
		}
		let out = '';
		const full = len - (len % 3);
		for (let i = 0; i < full; i += 3) {
			const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
			out += B64_PAIR[n >> 12] + B64_PAIR[n & 4095];
		}
		const rem = len - full;
		if (rem === 1) {
			const b0 = bytes[full];
			out += B64_PAIR[b0 << 4] + '==';
		} else if (rem === 2) {
			const n = (bytes[full] << 16) | (bytes[full + 1] << 8);
			out += B64_PAIR[n >> 12] + B64_CHARS[(n >> 6) & 63] + '=';
		}
		return out;
	}
	function base64ToBytes(str) {
		const len = str.length;
		let pad = 0;
		if (len > 0 && str.charCodeAt(len - 1) === 61) pad++;
		if (len > 1 && str.charCodeAt(len - 2) === 61) pad++;
		const outLen = Math.max(0, (len * 3) / 4 - pad) | 0;
		const out = new Uint8Array(outLen);
		const full = pad ? len - 4 : len;
		let o = 0;
		for (let i = 0; i < full; i += 4) {
			const c0 = B64_LUT[str.charCodeAt(i)] || 0;
			const c1 = B64_LUT[str.charCodeAt(i + 1)] || 0;
			const c2 = B64_LUT[str.charCodeAt(i + 2)] || 0;
			const c3 = B64_LUT[str.charCodeAt(i + 3)] || 0;
			out[o] = (c0 << 2) | (c1 >> 4);
			out[o + 1] = ((c1 & 15) << 4) | (c2 >> 2);
			out[o + 2] = ((c2 & 3) << 6) | c3;
			o += 3;
		}
		if (pad && full >= 0) {
			const c0 = B64_LUT[str.charCodeAt(full)] || 0;
			const c1 = B64_LUT[str.charCodeAt(full + 1)] || 0;
			const c2 = B64_LUT[str.charCodeAt(full + 2)] || 0;
			const c3 = B64_LUT[str.charCodeAt(full + 3)] || 0;
			if (o < outLen) out[o++] = (c0 << 2) | (c1 >> 4);
			if (o < outLen) out[o++] = ((c1 & 15) << 4) | (c2 >> 2);
			if (o < outLen) out[o++] = ((c2 & 3) << 6) | c3;
		}
		return out;
	}
	function typedCtorOf(name) {
		switch (name) {
			case 'Int8Array':
				return typeof Int8Array === 'function' ? Int8Array : null;
			case 'Uint8Array':
				return typeof Uint8Array === 'function' ? Uint8Array : null;
			case 'Uint8ClampedArray':
				return typeof Uint8ClampedArray === 'function' ? Uint8ClampedArray : null;
			case 'Int16Array':
				return typeof Int16Array === 'function' ? Int16Array : null;
			case 'Uint16Array':
				return typeof Uint16Array === 'function' ? Uint16Array : null;
			case 'Int32Array':
				return typeof Int32Array === 'function' ? Int32Array : null;
			case 'Uint32Array':
				return typeof Uint32Array === 'function' ? Uint32Array : null;
			case 'Float32Array':
				return typeof Float32Array === 'function' ? Float32Array : null;
			case 'Float64Array':
				return typeof Float64Array === 'function' ? Float64Array : null;
			case 'BigInt64Array':
				return typeof BigInt64Array === 'function' ? BigInt64Array : null;
			case 'BigUint64Array':
				return typeof BigUint64Array === 'function' ? BigUint64Array : null;
			case 'DataView':
				return typeof DataView === 'function' ? DataView : null;
			default:
				return undefined;
		}
	}
	function getViewTag(v) {
		const tag = Object.prototype.toString.call(v);
		const name = tag.slice(8, -1);
		return typedCtorOf(name) !== undefined ? name : 'Uint8Array';
	}
	function isPortLikeValue(v, tag) {
		if (tag === '[object MessagePort]') return true;
		if (typeof MessagePort === 'function' && v instanceof MessagePort) {
			return true;
		}
		if (
			typeof v.postMessage === 'function' &&
			typeof v.start === 'function' &&
			typeof v.addEventListener === 'function' &&
			typeof v.close === 'function'
		) {
			return true;
		}
		return false;
	}
	function isExternalHandleValue(v, tag) {
		if (
			tag === '[object WebAssembly.Module]' ||
			tag === '[object Blob]' ||
			tag === '[object SharedArrayBuffer]' ||
			tag === '[object MessagePort]' ||
			tag === '[object OffscreenCanvas]'
		) {
			return true;
		}
		if (
			typeof WebAssembly !== 'undefined' &&
			typeof WebAssembly.Module === 'function' &&
			v instanceof WebAssembly.Module
		) {
			return true;
		}
		if (typeof Blob === 'function' && v instanceof Blob) return true;
		if (
			typeof SharedArrayBuffer === 'function' &&
			v instanceof SharedArrayBuffer
		) {
			return true;
		}
		if (isPortLikeValue(v, tag)) {
			return true;
		}
		return false;
	}
	function encode(value, externalTable) {
		const nodes = [];
		const seen = new Map();
		function walk(v) {
			if (v === undefined) return ['u'];
			if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
			if (typeof v === 'number') {
				if (Number.isNaN(v)) return ['n', 'NaN'];
				if (v === Infinity) return ['n', 'Inf'];
				if (v === -Infinity) return ['n', '-Inf'];
				if (Object.is(v, -0)) return ['n', '-0'];
				return v;
			}
			if (typeof v === 'bigint') return ['b', v.toString()];
			if (typeof v !== 'object') return ['u'];
			const existing = seen.get(v);
			if (existing !== undefined) return ['$', existing];
			if (!externalTable) {
				const proto = Object.getPrototypeOf(v);
				if (
					(proto === Object.prototype || proto === null) &&
					!(Symbol.toStringTag in v)
				) {
					const id = nodes.length;
					seen.set(v, id);
					const entries = [];
					nodes.push({ t: 'O', e: entries });
					for (const k in v) {
						if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
						entries.push([k, walk(v[k])]);
					}
					return ['$', id];
				}
				if (Array.isArray(v) && !(Symbol.toStringTag in v)) {
					const id = nodes.length;
					seen.set(v, id);
					const arrLen = v.length;
					const elems = new Array(arrLen);
					nodes.push({ t: 'A', e: elems });
					for (let i = 0; i < arrLen; i++) {
						elems[i] = i in v ? walk(v[i]) : ['h'];
					}
					return ['$', id];
				}
			}
			const tag = Object.prototype.toString.call(v);
			if (
				externalTable &&
				typeof externalTable.registerPort === 'function' &&
				isPortLikeValue(v, tag)
			) {
				const portId = externalTable.registerPort(v);
				if (typeof portId === 'number') return ['p', portId];
			}
			if (externalTable && typeof externalTable.getId === 'function') {
				const knownId = externalTable.getId(v);
				if (knownId !== undefined) return ['x', knownId];
			}
			if (
				externalTable &&
				typeof externalTable.register === 'function' &&
				isExternalHandleValue(v, tag)
			) {
				return ['x', externalTable.register(v)];
			}
			if (tag === '[object Date]') {
				const t = v.getTime();
				return ['d', Number.isNaN(t) ? 'NaN' : t];
			}
			if (tag === '[object RegExp]') {
				return ['r', v.source, v.flags];
			}
			if (tag === '[object ArrayBuffer]') {
				return ['ab', bytesToBase64(new Uint8Array(v))];
			}
			if (typeof ArrayBuffer === 'function' && ArrayBuffer.isView(v)) {
				if (
					externalTable &&
					typeof externalTable.register === 'function' &&
					typeof SharedArrayBuffer === 'function' &&
					v.buffer instanceof SharedArrayBuffer
				) {
					return ['x', externalTable.register(v)];
				}
				const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
				return ['ta', getViewTag(v), bytesToBase64(bytes)];
			}
			const id = nodes.length;
			seen.set(v, id);
			if (Array.isArray(v)) {
				const node = { t: 'A', e: [] };
				nodes.push(node);
				for (let i = 0; i < v.length; i++) {
					node.e.push(i in v ? walk(v[i]) : ['h']);
				}
				return ['$', id];
			}
			if (tag === '[object Map]') {
				const node = { t: 'M', e: [] };
				nodes.push(node);
				for (const [mk, mv] of v.entries()) {
					node.e.push([walk(mk), walk(mv)]);
				}
				return ['$', id];
			}
			if (tag === '[object Set]') {
				const node = { t: 'S', e: [] };
				nodes.push(node);
				for (const sv of v.values()) {
					node.e.push(walk(sv));
				}
				return ['$', id];
			}
			const node = { t: 'O', e: [] };
			nodes.push(node);
			for (const k in v) {
				if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
				node.e.push([k, walk(v[k])]);
			}
			return ['$', id];
		}
		const r = walk(value);
		return JSON.stringify({ r, n: nodes });
	}
	function decode(str, externalTable) {
		const env = JSON.parse(str);
		if (!env || typeof env !== 'object') return undefined;
		const rawNodes = Array.isArray(env.n) ? env.n : [];
		const built = new Array(rawNodes.length);
		for (let i = 0; i < rawNodes.length; i++) {
			const rn = rawNodes[i];
			if (!rn || typeof rn !== 'object') built[i] = undefined;
			else if (rn.t === 'A')
				built[i] = Array.isArray(rn.e) ? new Array(rn.e.length) : [];
			else if (rn.t === 'M') built[i] = new Map();
			else if (rn.t === 'S') built[i] = new Set();
			else built[i] = {};
		}
		function revive(ref) {
			if (!Array.isArray(ref)) return ref;
			const kind = ref[0];
			if (kind === 'u') return undefined;
			if (kind === 'p') {
				if (externalTable && typeof externalTable.resolvePort === 'function') {
					return externalTable.resolvePort(ref[1]);
				}
				return undefined;
			}
			if (kind === 'x') {
				if (externalTable && typeof externalTable.resolve === 'function') {
					return externalTable.resolve(ref[1]);
				}
				return undefined;
			}
			if (kind === '$') return built[ref[1]];
			if (kind === 'n') {
				if (ref[1] === 'NaN') return NaN;
				if (ref[1] === 'Inf') return Infinity;
				if (ref[1] === '-Inf') return -Infinity;
				if (ref[1] === '-0') return -0;
				return Number(ref[1]);
			}
			if (kind === 'b') {
				try {
					return BigInt(ref[1]);
				} catch {
					return undefined;
				}
			}
			if (kind === 'd') return new Date(ref[1] === 'NaN' ? NaN : ref[1]);
			if (kind === 'r') return new RegExp(ref[1], ref[2]);
			if (kind === 'ab') return base64ToBytes(ref[1]).buffer;
			if (kind === 'ta') {
				const bytes = base64ToBytes(ref[2]);
				const Ctor = typedCtorOf(ref[1]);
				if (!Ctor) return bytes;
				if (ref[1] === 'DataView')
					return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
				if (ref[1] === 'Uint8Array') return bytes;
				return new Ctor(
					bytes.buffer,
					bytes.byteOffset,
					(bytes.byteLength / Ctor.BYTES_PER_ELEMENT) | 0,
				);
			}
			return undefined;
		}
		for (let i = 0; i < rawNodes.length; i++) {
			const rn = rawNodes[i];
			if (!rn || typeof rn !== 'object') continue;
			const obj = built[i];
			if (rn.t === 'A') {
				for (let j = 0; j < rn.e.length; j++) {
					const item = rn.e[j];
					if (!(Array.isArray(item) && item[0] === 'h')) {
						obj[j] = revive(item);
					}
				}
			} else if (rn.t === 'M') {
				for (let j = 0; j < rn.e.length; j++) {
					obj.set(revive(rn.e[j][0]), revive(rn.e[j][1]));
				}
			} else if (rn.t === 'S') {
				for (let j = 0; j < rn.e.length; j++) {
					obj.add(revive(rn.e[j]));
				}
			} else {
				for (let j = 0; j < rn.e.length; j++) {
					const k = rn.e[j][0];
					const v = revive(rn.e[j][1]);
					if (k === '__proto__') {
						Object.defineProperty(obj, k, {
							value: v,
							writable: true,
							enumerable: true,
							configurable: true,
						});
					} else {
						obj[k] = v;
					}
				}
			}
		}
		return revive(env.r);
	}
	return { encode, decode };
})()
`;

interface ExternalHandleTable {
	getId?: (value: unknown) => number | undefined;
	register?: (value: unknown) => number;
	resolve?: (id: number) => unknown;
	registerPort?: (value: unknown) => number | undefined;
	resolvePort?: (id: number) => unknown;
}

interface HostPortLike {
	postMessage(data: unknown, transfer?: unknown): void;
	start(): void;
	close(): void;
	addEventListener(type: string, listener: (ev: unknown) => void): void;
	removeEventListener(type: string, listener: (ev: unknown) => void): void;
}

function isHostPortLike(value: unknown): value is HostPortLike {
	if (value === null || typeof value !== 'object') return false;
	const candidate = value as Record<string, unknown>;
	return (
		value instanceof VirtualMessagePort ||
		(typeof MessagePort === 'function' && value instanceof MessagePort) ||
		(typeof candidate.postMessage === 'function' &&
			typeof candidate.start === 'function' &&
			typeof candidate.close === 'function' &&
			typeof candidate.addEventListener === 'function' &&
			typeof candidate.removeEventListener === 'function')
	);
}

function extractTransferHostPorts(transferOrOptions: unknown): HostPortLike[] {
	const raw = Array.isArray(transferOrOptions)
		? transferOrOptions
		: transferOrOptions !== null &&
			  typeof transferOrOptions === 'object' &&
			  Array.isArray((transferOrOptions as { transfer?: unknown }).transfer)
			? (transferOrOptions as { transfer: readonly unknown[] }).transfer
			: [];
	const ports: HostPortLike[] = [];
	for (let i = 0; i < raw.length; i++) {
		const item = raw[i];
		if (isHostPortLike(item)) {
			ports.push(item);
		}
	}
	return ports;
}

// ---------------------------------------------------------------------------
// Classic dynamic import() rewriter & ESM-to-async-body transformer for
// VirtualWorker realms (mirrors vdomWorker.ts's __stompDynImport__ pattern).
// ---------------------------------------------------------------------------

function isWorkerRegexPrecedingKeyword(word: string): boolean {
	switch (word.length) {
		case 2:
			return word === 'in' || word === 'of' || word === 'do';
		case 3:
			return word === 'new';
		case 4:
			return word === 'case' || word === 'void' || word === 'else';
		case 5:
			return word === 'throw' || word === 'yield' || word === 'await';
		case 6:
			return word === 'return' || word === 'delete' || word === 'typeof';
		case 10:
			return word === 'instanceof';
		default:
			return false;
	}
}

function isWorkerIdentPart(c: number): boolean {
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 36
	);
}

function isWorkerWs(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

function skipWorkerWsAndComments(code: string, pos: number): number {
	const len = code.length;
	let i = pos;
	while (i < len) {
		const c = code.charCodeAt(i);
		if (isWorkerWs(c)) {
			i++;
			continue;
		}
		if (c === 47 /* '/' */ && i + 1 < len) {
			const c1 = code.charCodeAt(i + 1);
			if (c1 === 47 /* '/' */) {
				const nl = code.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl + 1;
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const end = code.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
		}
		break;
	}
	return i;
}

function prevWorkerNonWsIndexBefore(code: string, pos: number): number {
	let i = pos - 1;
	while (i >= 0) {
		const c = code.charCodeAt(i);
		if (isWorkerWs(c)) {
			i--;
			continue;
		}
		if (
			c === 47 /* '/' */ &&
			i > 0 &&
			code.charCodeAt(i - 1) === 42 /* '*' */
		) {
			const start = code.lastIndexOf('/*', i - 2);
			if (start !== -1) {
				i = start - 1;
				continue;
			}
		}
		return i;
	}
	return -1;
}

function canWorkerSlashStartRegexAt(code: string, slashIdx: number): boolean {
	const prevIdx = prevWorkerNonWsIndexBefore(code, slashIdx);
	if (prevIdx < 0) return true;
	const ch = code.charCodeAt(prevIdx);
	if (
		ch === 40 || // (
		ch === 91 || // [
		ch === 123 || // {
		ch === 44 || // ,
		ch === 59 || // ;
		ch === 58 || // :
		ch === 63 || // ?
		ch === 33 || // !
		ch === 61 || // =
		ch === 38 || // &
		ch === 124 || // |
		ch === 94 || // ^
		ch === 126 || // ~
		ch === 43 || // +
		ch === 45 || // -
		ch === 42 || // *
		ch === 47 || // /
		ch === 37 || // %
		ch === 60 || // <
		ch === 62 // >
	) {
		return true;
	}
	if (isWorkerIdentPart(ch)) {
		let start = prevIdx;
		while (start > 0 && isWorkerIdentPart(code.charCodeAt(start - 1))) {
			start--;
		}
		const word = code.slice(start, prevIdx + 1);
		return isWorkerRegexPrecedingKeyword(word);
	}
	return false;
}

function readWorkerStringEnd(code: string, start: number): number {
	const quote = code.charCodeAt(start);
	const len = code.length;
	let i = start + 1;
	while (i < len) {
		const c = code.charCodeAt(i);
		if (c === 92 /* '\\' */) {
			i += 2;
			continue;
		}
		if (c === quote) return i + 1;
		i++;
	}
	return len;
}

function readWorkerRegexEnd(code: string, start: number): number {
	const len = code.length;
	let i = start + 1;
	let inClass = false;
	while (i < len) {
		const c = code.charCodeAt(i);
		if (c === 92 /* '\\' */) {
			i += 2;
			continue;
		}
		if (c === 10 || c === 13) return -1;
		if (c === 91 /* '[' */) {
			inClass = true;
		} else if (c === 93 /* ']' */) {
			inClass = false;
		} else if (c === 47 /* '/' */ && !inClass) {
			i++;
			while (i < len && isWorkerIdentPart(code.charCodeAt(i))) i++;
			return i;
		}
		i++;
	}
	return -1;
}

function scanWorkerTemplateSegment(
	code: string,
	start: number,
): { end: number; enteredExpr: boolean } {
	const len = code.length;
	let i = start;
	while (i < len) {
		const c = code.charCodeAt(i);
		if (c === 92 /* '\\' */) {
			i += 2;
			continue;
		}
		if (c === 96 /* '`' */) {
			return { end: i + 1, enteredExpr: false };
		}
		if (c === 36 /* '$' */ && i + 1 < len && code.charCodeAt(i + 1) === 123) {
			return { end: i + 2, enteredExpr: true };
		}
		i++;
	}
	return { end: len, enteredExpr: false };
}

function findWorkerMatchingDelimiter(
	code: string,
	openPos: number,
	openChar: number,
	closeChar: number,
): number {
	const len = code.length;
	let depth = 0;
	let i = openPos;
	const tplStack: number[] = [];
	while (i < len) {
		const c = code.charCodeAt(i);
		if (c === 39 || c === 34) {
			i = readWorkerStringEnd(code, i);
			continue;
		}
		if (c === 96 /* '`' */) {
			const seg = scanWorkerTemplateSegment(code, i + 1);
			i = seg.end;
			if (seg.enteredExpr) {
				if (openChar === 123) depth++;
				tplStack.push(depth);
			}
			continue;
		}
		if (c === 47 /* '/' */ && i + 1 < len) {
			const c1 = code.charCodeAt(i + 1);
			if (c1 === 47) {
				const nl = code.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl + 1;
				continue;
			}
			if (c1 === 42) {
				const end = code.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canWorkerSlashStartRegexAt(code, i)) {
				const reEnd = readWorkerRegexEnd(code, i);
				if (reEnd !== -1) {
					i = reEnd;
					continue;
				}
			}
		}
		if (c === 125 /* '}' */ && tplStack.length > 0) {
			if (openChar !== 123 || tplStack[tplStack.length - 1] === depth) {
				tplStack.pop();
				if (openChar === 123) depth--;
				const seg = scanWorkerTemplateSegment(code, i + 1);
				i = seg.end;
				if (seg.enteredExpr) {
					if (openChar === 123) depth++;
					tplStack.push(depth);
				}
				continue;
			}
		}
		if (c === openChar) {
			depth++;
		} else if (c === closeChar) {
			depth--;
			if (depth === 0) return i + 1;
		}
		i++;
	}
	return -1;
}

function isWorkerMethodDefinitionParen(
	code: string,
	parenPos: number,
): boolean {
	const closeEnd = findWorkerMatchingDelimiter(code, parenPos, 40, 41);
	if (closeEnd === -1) return false;
	const afterClose = skipWorkerWsAndComments(code, closeEnd);
	return afterClose < code.length && code.charCodeAt(afterClose) === 123;
}

function isWorkerJsIdent(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	const c0 = s.charCodeAt(0);
	if (!(
		(c0 >= 97 && c0 <= 122) ||
		(c0 >= 65 && c0 <= 90) ||
		c0 === 95 ||
		c0 === 36
	))
		return false;
	for (let i = 1; i < len; i++) {
		const c = s.charCodeAt(i);
		if (!(
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 95 ||
			c === 36
		))
			return false;
	}
	return true;
}

function formatWorkerPropAccess(obj: string, prop: string): string {
	const trimmed = prop.trim();
	if (isWorkerJsIdent(trimmed)) {
		return `${obj}.${trimmed}`;
	}
	return `${obj}[${trimmed}]`;
}

function stripWorkerComments(raw: string): string {
	let slash = raw.indexOf('/');
	if (slash === -1) return raw;
	const len = raw.length;
	let out = '';
	let last = 0;
	while (slash !== -1 && slash + 1 < len) {
		const next = raw.charCodeAt(slash + 1);
		if (next === 42) {
			const close = raw.indexOf('*/', slash + 2);
			if (close !== -1) {
				out += raw.slice(last, slash);
				last = close + 2;
				slash = raw.indexOf('/', last);
				continue;
			}
			slash = raw.indexOf('/', slash + 1);
		} else if (next === 47) {
			out += raw.slice(last, slash);
			const nl = raw.indexOf('\n', slash + 2);
			if (nl === -1) return out;
			last = nl;
			slash = raw.indexOf('/', last);
		} else {
			slash = raw.indexOf('/', slash + 1);
		}
	}
	return last === 0 ? raw : out + raw.slice(last);
}
const WORKER_AS_SPEC_RE =
	/^(['"][^'"]*['"]|[A-Za-z_$][\w$]*)\s+as\s+(['"][^'"]*['"]|[A-Za-z_$][\w$]*)$/;

function parseWorkerImportExportSpecifiers(
	listText: string,
): Array<{ imported: string; local: string }> {
	const pairs: Array<{ imported: string; local: string }> = [];
	const len = listText.length;
	let start = 0;
	while (start <= len) {
		const comma = listText.indexOf(',', start);
		const end = comma === -1 ? len : comma;
		const raw = listText.slice(start, end);
		const item = stripWorkerComments(raw).trim();
		if (item) {
			const asMatch =
				item.indexOf('as') >= 0 ? WORKER_AS_SPEC_RE.exec(item) : null;
			if (asMatch) {
				pairs.push({ imported: asMatch[1]!, local: asMatch[2]! });
			} else {
				pairs.push({ imported: item, local: item });
			}
		}
		if (comma === -1) break;
		start = comma + 1;
	}
	return pairs;
}

function skipWorkerImportAttributes(code: string, pos: number): number {
	const next = skipWorkerWsAndComments(code, pos);
	if (
		(code.startsWith('with', next) &&
			!isWorkerIdentPart(code.charCodeAt(next + 4) || 0)) ||
		(code.startsWith('assert', next) &&
			!isWorkerIdentPart(code.charCodeAt(next + 6) || 0))
	) {
		const kwLen = code.startsWith('with', next) ? 4 : 6;
		const bracePos = skipWorkerWsAndComments(code, next + kwLen);
		if (code.charCodeAt(bracePos) === 123) {
			const end = findWorkerMatchingDelimiter(code, bracePos, 123, 125);
			if (end !== -1) return skipWorkerWsAndComments(code, end);
		}
	}
	return next;
}

function findWorkerImportFromClause(
	code: string,
	start: number,
): { fromStart: number; specLiteral: string; end: number } | null {
	const len = code.length;
	let i = start;
	let braceDepth = 0;
	while (i < len) {
		const c = code.charCodeAt(i);
		if (c === 39 || c === 34) {
			i = readWorkerStringEnd(code, i);
			continue;
		}
		if (c === 47 && i + 1 < len) {
			const c1 = code.charCodeAt(i + 1);
			if (c1 === 47) {
				const nl = code.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl + 1;
				continue;
			}
			if (c1 === 42) {
				const end = code.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
		}
		if (c === 123) {
			braceDepth++;
			i++;
			continue;
		}
		if (c === 125) {
			braceDepth = Math.max(0, braceDepth - 1);
			i++;
			continue;
		}
		if (
			braceDepth === 0 &&
			c === 102 /* 'f' */ &&
			code.startsWith('from', i) &&
			(i === start || !isWorkerIdentPart(code.charCodeAt(i - 1))) &&
			!isWorkerIdentPart(code.charCodeAt(i + 4) || 0)
		) {
			const afterFrom = skipWorkerWsAndComments(code, i + 4);
			const q = code.charCodeAt(afterFrom);
			if (q === 39 || q === 34) {
				const strEnd = readWorkerStringEnd(code, afterFrom);
				const specLiteral = code.slice(afterFrom, strEnd);
				let stmtEnd = skipWorkerImportAttributes(code, strEnd);
				if (code.charCodeAt(stmtEnd) === 59 /* ';' */) stmtEnd++;
				return { fromStart: i, specLiteral, end: stmtEnd };
			}
		}
		if (braceDepth === 0 && c === 59 /* ';' */) {
			return null;
		}
		i++;
	}
	return null;
}

function rewriteWorkerImportClause(
	clause: string,
	specLiteral: string,
	tmp: string,
): string {
	const trimmed = clause.trim();
	const bindings: string[] = [];
	const starOnly = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed);
	if (starOnly) {
		return `const ${starOnly[1]} = await __import(${specLiteral});`;
	}
	if (isWorkerJsIdent(trimmed)) {
		return `const ${trimmed} = (await __import(${specLiteral})).default;`;
	}
	let rest = trimmed;
	const defPrefix = /^([A-Za-z_$][\w$]*)\s*,\s*([\s\S]+)$/.exec(rest);
	if (defPrefix) {
		bindings.push(`${defPrefix[1]} = ${tmp}.default`);
		rest = defPrefix[2]!.trim();
	}
	const starRest = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(rest);
	if (starRest) {
		bindings.push(`${starRest[1]} = ${tmp}`);
	} else if (rest.startsWith('{') && rest.endsWith('}')) {
		const pairs = parseWorkerImportExportSpecifiers(rest.slice(1, -1));
		for (const p of pairs) {
			bindings.push(`${p.local} = ${formatWorkerPropAccess(tmp, p.imported)}`);
		}
	}
	if (bindings.length === 0) {
		return `await __import(${specLiteral});`;
	}
	return `const ${tmp} = await __import(${specLiteral}); const ${bindings.join(', ')};`;
}

function findWorkerClassBodyOpenBrace(code: string, start: number): number {
	const len = code.length;
	let i = start;
	let parenDepth = 0;
	let bracketDepth = 0;
	while (i < len) {
		const c = code.charCodeAt(i);
		if (c === 39 || c === 34) {
			i = readWorkerStringEnd(code, i);
			continue;
		}
		if (c === 47 && i + 1 < len) {
			const c1 = code.charCodeAt(i + 1);
			if (c1 === 47) {
				const nl = code.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl + 1;
				continue;
			}
			if (c1 === 42) {
				const end = code.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
		}
		if (c === 40) parenDepth++;
		else if (c === 41) parenDepth = Math.max(0, parenDepth - 1);
		else if (c === 91) bracketDepth++;
		else if (c === 93) bracketDepth = Math.max(0, bracketDepth - 1);
		else if (c === 123 && parenDepth === 0 && bracketDepth === 0) return i;
		i++;
	}
	return -1;
}

function findWorkerVarDeclEnd(code: string, start: number): number {
	const len = code.length;
	let i = start;
	let parenDepth = 0;
	let braceDepth = 0;
	let bracketDepth = 0;
	const tplStack: number[] = [];
	while (i < len) {
		const c = code.charCodeAt(i);
		if (c === 39 || c === 34) {
			i = readWorkerStringEnd(code, i);
			continue;
		}
		if (c === 96) {
			const seg = scanWorkerTemplateSegment(code, i + 1);
			i = seg.end;
			if (seg.enteredExpr) {
				braceDepth++;
				tplStack.push(braceDepth);
			}
			continue;
		}
		if (c === 47 && i + 1 < len) {
			const c1 = code.charCodeAt(i + 1);
			if (c1 === 47) {
				const nl = code.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl + 1;
				continue;
			}
			if (c1 === 42) {
				const end = code.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canWorkerSlashStartRegexAt(code, i)) {
				const reEnd = readWorkerRegexEnd(code, i);
				if (reEnd !== -1) {
					i = reEnd;
					continue;
				}
			}
		}
		if (c === 123) {
			braceDepth++;
			i++;
			continue;
		}
		if (c === 125) {
			if (tplStack.length > 0 && tplStack[tplStack.length - 1] === braceDepth) {
				tplStack.pop();
				braceDepth--;
				const seg = scanWorkerTemplateSegment(code, i + 1);
				i = seg.end;
				if (seg.enteredExpr) {
					braceDepth++;
					tplStack.push(braceDepth);
				}
				continue;
			}
			braceDepth = Math.max(0, braceDepth - 1);
			i++;
			continue;
		}
		if (c === 40) parenDepth++;
		else if (c === 41) parenDepth = Math.max(0, parenDepth - 1);
		else if (c === 91) bracketDepth++;
		else if (c === 93) bracketDepth = Math.max(0, bracketDepth - 1);
		else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
			if (c === 59 /* ';' */) return i + 1;
			if (c === 10 || c === 13) {
				const prev = prevWorkerNonWsIndexBefore(code, i);
				const prevChar = prev >= 0 ? code.charCodeAt(prev) : 0;
				const next = skipWorkerWsAndComments(code, i + 1);
				const nextChar = next < len ? code.charCodeAt(next) : 0;
				if (
					prevChar !== 44 && // ,
					prevChar !== 61 && // =
					prevChar !== 43 && // +
					prevChar !== 45 && // -
					prevChar !== 42 && // *
					prevChar !== 47 && // /
					prevChar !== 63 && // ?
					prevChar !== 58 && // :
					prevChar !== 38 && // &
					prevChar !== 124 && // |
					prevChar !== 46 && // .
					nextChar !== 46 && // .
					nextChar !== 63 && // ?
					nextChar !== 58 && // :
					nextChar !== 44 // ,
				) {
					return i;
				}
			}
		}
		i++;
	}
	return len;
}

function extractWorkerPatternNames(pattern: string, out: string[]): void {
	const trimmed = pattern.trim();
	if (!trimmed) return;
	if (isWorkerJsIdent(trimmed)) {
		out.push(trimmed);
		return;
	}
	const isObj = trimmed.startsWith('{') && trimmed.endsWith('}');
	const isArr = trimmed.startsWith('[') && trimmed.endsWith(']');
	if (!isObj && !isArr) return;
	const inner = trimmed.slice(1, -1);
	let depth = 0;
	let start = 0;
	const parts: string[] = [];
	for (let i = 0; i < inner.length; i++) {
		const c = inner.charCodeAt(i);
		if (c === 39 || c === 34) {
			i = readWorkerStringEnd(inner, i) - 1;
			continue;
		}
		if (c === 123 || c === 91 || c === 40) depth++;
		else if (c === 125 || c === 93 || c === 41) depth = Math.max(0, depth - 1);
		else if (c === 44 && depth === 0) {
			parts.push(inner.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(inner.slice(start));
	for (const part of parts) {
		let seg = part.trim();
		if (!seg) continue;
		if (seg.startsWith('...')) seg = seg.slice(3).trim();
		// Strip default value (`= ...`) at depth 0.
		let eqPos = -1;
		let d = 0;
		for (let i = 0; i < seg.length; i++) {
			const c = seg.charCodeAt(i);
			if (c === 39 || c === 34) {
				i = readWorkerStringEnd(seg, i) - 1;
				continue;
			}
			if (c === 123 || c === 91 || c === 40) d++;
			else if (c === 125 || c === 93 || c === 41) d = Math.max(0, d - 1);
			else if (c === 61 && d === 0) {
				eqPos = i;
				break;
			}
		}
		if (eqPos !== -1) seg = seg.slice(0, eqPos).trim();
		if (isObj) {
			let colonPos = -1;
			let cd = 0;
			for (let i = 0; i < seg.length; i++) {
				const c = seg.charCodeAt(i);
				if (c === 39 || c === 34) {
					i = readWorkerStringEnd(seg, i) - 1;
					continue;
				}
				if (c === 123 || c === 91 || c === 40) cd++;
				else if (c === 125 || c === 93 || c === 41) cd = Math.max(0, cd - 1);
				else if (c === 58 && cd === 0) {
					colonPos = i;
					break;
				}
			}
			if (colonPos !== -1) seg = seg.slice(colonPos + 1).trim();
		}
		extractWorkerPatternNames(seg, out);
	}
}

function extractWorkerVarDeclNames(
	code: string,
	start: number,
	end: number,
): string[] {
	const names: string[] = [];
	let i = start;
	while (i < end) {
		i = skipWorkerWsAndComments(code, i);
		if (i >= end) break;
		const c = code.charCodeAt(i);
		let patEnd = i;
		if (c === 123 || c === 91) {
			const matched = findWorkerMatchingDelimiter(
				code,
				i,
				c,
				c === 123 ? 125 : 93,
			);
			patEnd = matched === -1 ? end : Math.min(matched, end);
		} else {
			while (patEnd < end && isWorkerIdentPart(code.charCodeAt(patEnd))) {
				patEnd++;
			}
		}
		if (patEnd > i) {
			extractWorkerPatternNames(code.slice(i, patEnd), names);
		}
		// Advance to next top-level `,` or end of declaration.
		let j = patEnd;
		let paren = 0;
		let brace = 0;
		let bracket = 0;
		while (j < end) {
			const ch = code.charCodeAt(j);
			if (ch === 39 || ch === 34) {
				j = readWorkerStringEnd(code, j);
				continue;
			}
			if (ch === 96) {
				const seg = scanWorkerTemplateSegment(code, j + 1);
				j = seg.end;
				continue;
			}
			if (ch === 40) paren++;
			else if (ch === 41) paren = Math.max(0, paren - 1);
			else if (ch === 123) brace++;
			else if (ch === 125) brace = Math.max(0, brace - 1);
			else if (ch === 91) bracket++;
			else if (ch === 93) bracket = Math.max(0, bracket - 1);
			else if (ch === 44 && paren === 0 && brace === 0 && bracket === 0) {
				j++;
				break;
			}
			j++;
		}
		i = j;
	}
	return names;
}

const WORKER_IMPORT_CALL_RE = /\bimport\s*(?:\(|\/[/*])/;
const WORKER_ESM_KW_RE = /\b(?:import|export)\b/;
const WORKER_ESM_IMPORT_KW_RE = /\bimport\b/;

/**
 * Rewrites classic dynamic `import(...)` expressions to invoke `importCallee(...)`,
 * skipping strings, comments, regexes, template literal text (while rewriting
 * inside `${...}`), member accesses (`obj.import(...)`), and method definitions.
 */
export function rewriteWorkerClassicDynamicImports(
	code: string,
	importCallee: string,
): string {
	if (!code || !code.includes('import')) return code;
	if (code.length >= 256 && !WORKER_IMPORT_CALL_RE.test(code)) return code;
	const len = code.length;
	const chunks: string[] = [];
	let flushStart = 0;
	let i = 0;
	let braceDepth = 0;
	const tplStack: number[] = [];

	while (i < len) {
		const c = code.charCodeAt(i);
		if (c === 47 /* '/' */ && i + 1 < len) {
			const c1 = code.charCodeAt(i + 1);
			if (c1 === 47) {
				const nl = code.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl + 1;
				continue;
			}
			if (c1 === 42) {
				const end = code.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canWorkerSlashStartRegexAt(code, i)) {
				const reEnd = readWorkerRegexEnd(code, i);
				if (reEnd !== -1) {
					i = reEnd;
					continue;
				}
			}
			i++;
			continue;
		}
		if (c === 39 || c === 34) {
			i = readWorkerStringEnd(code, i);
			continue;
		}
		if (c === 96 /* '`' */) {
			const seg = scanWorkerTemplateSegment(code, i + 1);
			i = seg.end;
			if (seg.enteredExpr) {
				braceDepth++;
				tplStack.push(braceDepth);
			}
			continue;
		}
		if (c === 123) {
			braceDepth++;
			i++;
			continue;
		}
		if (c === 125) {
			if (tplStack.length > 0 && tplStack[tplStack.length - 1] === braceDepth) {
				tplStack.pop();
				braceDepth--;
				const seg = scanWorkerTemplateSegment(code, i + 1);
				i = seg.end;
				if (seg.enteredExpr) {
					braceDepth++;
					tplStack.push(braceDepth);
				}
				continue;
			}
			braceDepth = Math.max(0, braceDepth - 1);
			i++;
			continue;
		}
		if (
			c === 105 /* 'i' */ &&
			code.startsWith('import', i) &&
			(i === 0 || !isWorkerIdentPart(code.charCodeAt(i - 1))) &&
			!isWorkerIdentPart(code.charCodeAt(i + 6) || 0)
		) {
			const wordStart = i;
			i += 6;
			const prevIdx = prevWorkerNonWsIndexBefore(code, wordStart);
			const prevCode = prevIdx >= 0 ? code.charCodeAt(prevIdx) : 0;
			if (prevCode !== 46 /* '.' */) {
				const afterWs = skipWorkerWsAndComments(code, i);
				if (
					code.charCodeAt(afterWs) === 40 /* '(' */ &&
					!isWorkerMethodDefinitionParen(code, afterWs)
				) {
					if (wordStart > flushStart) {
						chunks.push(code.slice(flushStart, wordStart));
					}
					chunks.push(importCallee);
					flushStart = i;
				}
			}
			continue;
		}
		i++;
	}

	if (chunks.length === 0) return code;
	if (flushStart < len) chunks.push(code.slice(flushStart));
	return chunks.join('');
}

/**
 * Transforms ES module syntax (`import`, `export`, `import.meta`, dynamic
 * `import()`) into an async function body using injected `exports`,
 * `__import(spec)`, and `__importMeta`.
 */
export function transformWorkerEsmToAsyncBody(
	code: string,
	nestedOnly = false,
): string {
	if (!code) return code;
	if (!code.includes('import') && (nestedOnly || !code.includes('export'))) {
		return code;
	}
	if (
		code.length >= 256 &&
		!(nestedOnly
			? WORKER_ESM_IMPORT_KW_RE.test(code)
			: WORKER_ESM_KW_RE.test(code))
	) {
		return code;
	}
	const len = code.length;
	const chunks: string[] = [];
	let flushStart = 0;
	let i = 0;
	let braceDepth = 0;
	let tempCounter = 0;
	const tplStack: number[] = [];

	const emit = (replaceStart: number, replacement: string, nextIdx: number) => {
		if (replaceStart > flushStart) {
			chunks.push(code.slice(flushStart, replaceStart));
		}
		if (replacement.length > 0) chunks.push(replacement);
		flushStart = nextIdx;
	};

	while (i < len) {
		const c = code.charCodeAt(i);
		if (c === 47 && i + 1 < len) {
			const c1 = code.charCodeAt(i + 1);
			if (c1 === 47) {
				const nl = code.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl + 1;
				continue;
			}
			if (c1 === 42) {
				const end = code.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canWorkerSlashStartRegexAt(code, i)) {
				const reEnd = readWorkerRegexEnd(code, i);
				if (reEnd !== -1) {
					i = reEnd;
					continue;
				}
			}
			i++;
			continue;
		}
		if (c === 39 || c === 34) {
			i = readWorkerStringEnd(code, i);
			continue;
		}
		if (c === 96) {
			const seg = scanWorkerTemplateSegment(code, i + 1);
			i = seg.end;
			if (seg.enteredExpr) {
				braceDepth++;
				tplStack.push(braceDepth);
			}
			continue;
		}
		if (c === 123) {
			braceDepth++;
			i++;
			continue;
		}
		if (c === 125) {
			if (tplStack.length > 0 && tplStack[tplStack.length - 1] === braceDepth) {
				tplStack.pop();
				braceDepth--;
				const seg = scanWorkerTemplateSegment(code, i + 1);
				i = seg.end;
				if (seg.enteredExpr) {
					braceDepth++;
					tplStack.push(braceDepth);
				}
				continue;
			}
			braceDepth = Math.max(0, braceDepth - 1);
			i++;
			continue;
		}

		// `import`
		if (
			c === 105 /* 'i' */ &&
			code.startsWith('import', i) &&
			(i === 0 || !isWorkerIdentPart(code.charCodeAt(i - 1))) &&
			!isWorkerIdentPart(code.charCodeAt(i + 6) || 0)
		) {
			const wordStart = i;
			i += 6;
			const prevIdx = prevWorkerNonWsIndexBefore(code, wordStart);
			const prevCode = prevIdx >= 0 ? code.charCodeAt(prevIdx) : 0;
			if (prevCode === 46 /* '.' */) continue;

			const afterWs = skipWorkerWsAndComments(code, i);
			// import.meta -> __importMeta
			if (code.charCodeAt(afterWs) === 46 /* '.' */) {
				const afterDot = skipWorkerWsAndComments(code, afterWs + 1);
				if (
					code.startsWith('meta', afterDot) &&
					!isWorkerIdentPart(code.charCodeAt(afterDot + 4) || 0)
				) {
					emit(wordStart, '__importMeta', afterDot + 4);
					i = afterDot + 4;
					continue;
				}
			}
			// Dynamic import(...) -> __import(...)
			if (
				code.charCodeAt(afterWs) === 40 /* '(' */ &&
				!isWorkerMethodDefinitionParen(code, afterWs)
			) {
				emit(wordStart, '__import', i);
				continue;
			}
			// Static top-level import
			if (!nestedOnly && braceDepth === 0) {
				const nextCode = code.charCodeAt(afterWs);
				if (nextCode === 39 || nextCode === 34) {
					const strEnd = readWorkerStringEnd(code, afterWs);
					const specLit = code.slice(afterWs, strEnd);
					let stmtEnd = skipWorkerImportAttributes(code, strEnd);
					if (code.charCodeAt(stmtEnd) === 59) stmtEnd++;
					emit(wordStart, `await __import(${specLit});`, stmtEnd);
					i = stmtEnd;
					continue;
				}
				const fromMatch = findWorkerImportFromClause(code, afterWs);
				if (fromMatch) {
					const clause = code.slice(afterWs, fromMatch.fromStart).trim();
					const tmp = `__stomp_m${tempCounter++}`;
					emit(
						wordStart,
						rewriteWorkerImportClause(clause, fromMatch.specLiteral, tmp),
						fromMatch.end,
					);
					i = fromMatch.end;
					continue;
				}
			}
			continue;
		}

		// `export`
		if (
			!nestedOnly &&
			braceDepth === 0 &&
			c === 101 /* 'e' */ &&
			code.startsWith('export', i) &&
			(i === 0 || !isWorkerIdentPart(code.charCodeAt(i - 1))) &&
			!isWorkerIdentPart(code.charCodeAt(i + 6) || 0)
		) {
			const wordStart = i;
			i += 6;
			const prevIdx = prevWorkerNonWsIndexBefore(code, wordStart);
			const prevCode = prevIdx >= 0 ? code.charCodeAt(prevIdx) : 0;
			if (prevCode === 46 /* '.' */) continue;

			const afterWs = skipWorkerWsAndComments(code, i);
			const restHead = code.slice(afterWs, afterWs + 96);

			// export default ...
			if (
				restHead.startsWith('default') &&
				!isWorkerIdentPart(restHead.charCodeAt(7) || 0)
			) {
				const afterDef = skipWorkerWsAndComments(code, afterWs + 7);
				const defHead = code.slice(afterDef, afterDef + 96);
				const namedFn =
					/^(async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][\w$]*)\s*\(/.exec(
						defHead,
					);
				if (namedFn) {
					emit(wordStart, `exports.default = ${namedFn[2]}; `, afterDef);
					i = afterDef;
					continue;
				}
				const namedClass = /^class\s+([A-Za-z_$][\w$]*)\b/.exec(defHead);
				if (namedClass) {
					const openBrace = findWorkerClassBodyOpenBrace(
						code,
						afterDef + namedClass[0].length,
					);
					if (openBrace !== -1) {
						const clsEnd = findWorkerMatchingDelimiter(
							code,
							openBrace,
							123,
							125,
						);
						if (clsEnd !== -1) {
							const transformedCls = transformWorkerEsmToAsyncBody(
								code.slice(afterDef, clsEnd),
								true,
							);
							let stmtEnd = skipWorkerWsAndComments(code, clsEnd);
							if (code.charCodeAt(stmtEnd) === 59) stmtEnd++;
							emit(
								wordStart,
								`${transformedCls} exports.default = ${namedClass[1]};`,
								stmtEnd,
							);
							i = stmtEnd;
							continue;
						}
					}
					emit(
						wordStart,
						`const ${namedClass[1]} = exports.default = `,
						afterDef,
					);
					i = afterDef;
					continue;
				}
				emit(wordStart, 'exports.default = ', afterDef);
				i = afterDef;
				continue;
			}

			// export * [as ns] from 'spec';
			if (code.charCodeAt(afterWs) === 42 /* '*' */) {
				const starFrom = findWorkerImportFromClause(code, afterWs + 1);
				if (starFrom) {
					const between = code.slice(afterWs + 1, starFrom.fromStart).trim();
					const asMatch =
						/^as(?:\s+([A-Za-z_$][\w$]*)|\s*(['"][^'"]*['"]))$/.exec(between);
					let rep: string;
					if (asMatch) {
						const nsKey = asMatch[1] ?? asMatch[2]!;
						rep = `${formatWorkerPropAccess('exports', nsKey)} = await __import(${starFrom.specLiteral});`;
					} else {
						const tmp = `__stomp_re${tempCounter++}`;
						rep = `{ const ${tmp} = await __import(${starFrom.specLiteral}); for (const __stomp_k in ${tmp}) { if (__stomp_k !== 'default' && Object.prototype.hasOwnProperty.call(${tmp}, __stomp_k)) { if (__stomp_k === '__proto__') Object.defineProperty(exports, __stomp_k, { value: ${tmp}[__stomp_k], writable: true, enumerable: true, configurable: true }); else exports[__stomp_k] = ${tmp}[__stomp_k]; } } }`;
					}
					emit(wordStart, rep, starFrom.end);
					i = starFrom.end;
					continue;
				}
			}

			// export { ... } [from 'spec'];
			if (code.charCodeAt(afterWs) === 123 /* '{' */) {
				const closeEnd = findWorkerMatchingDelimiter(code, afterWs, 123, 125);
				if (closeEnd !== -1) {
					const listText = code.slice(afterWs + 1, closeEnd - 1);
					const pairs = parseWorkerImportExportSpecifiers(listText);
					const afterClose = skipWorkerWsAndComments(code, closeEnd);
					if (
						code.startsWith('from', afterClose) &&
						!isWorkerIdentPart(code.charCodeAt(afterClose + 4) || 0)
					) {
						const afterFrom = skipWorkerWsAndComments(code, afterClose + 4);
						const q = code.charCodeAt(afterFrom);
						if (q === 39 || q === 34) {
							const strEnd = readWorkerStringEnd(code, afterFrom);
							const specLit = code.slice(afterFrom, strEnd);
							let stmtEnd = skipWorkerImportAttributes(code, strEnd);
							if (code.charCodeAt(stmtEnd) === 59) stmtEnd++;
							const tmp = `__stomp_re${tempCounter++}`;
							let assigns = '';
							for (let pi = 0; pi < pairs.length; pi++) {
								const p = pairs[pi]!;
								const part = `${formatWorkerPropAccess('exports', p.local)} = ${formatWorkerPropAccess(tmp, p.imported)};`;
								assigns = pi === 0 ? part : `${assigns} ${part}`;
							}
							emit(
								wordStart,
								`{ const ${tmp} = await __import(${specLit}); ${assigns} }`,
								stmtEnd,
							);
							i = stmtEnd;
							continue;
						}
					}
					let stmtEnd = afterClose;
					if (code.charCodeAt(stmtEnd) === 59) stmtEnd++;
					let assigns = '';
					for (let pi = 0; pi < pairs.length; pi++) {
						const p = pairs[pi]!;
						const part = `${formatWorkerPropAccess('exports', p.local)} = ${p.imported};`;
						assigns = pi === 0 ? part : `${assigns} ${part}`;
					}
					emit(wordStart, assigns, stmtEnd);
					i = stmtEnd;
					continue;
				}
			}

			// export [async] function[*] name(...)
			const fnMatch =
				/^(async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][\w$]*)\s*\(/.exec(
					restHead,
				);
			if (fnMatch) {
				emit(wordStart, `exports.${fnMatch[2]} = ${fnMatch[2]}; `, afterWs);
				i = afterWs;
				continue;
			}

			// export class Name ...
			const clsMatch = /^class\s+([A-Za-z_$][\w$]*)\b/.exec(restHead);
			if (clsMatch) {
				const openBrace = findWorkerClassBodyOpenBrace(
					code,
					afterWs + clsMatch[0].length,
				);
				if (openBrace !== -1) {
					const clsEnd = findWorkerMatchingDelimiter(code, openBrace, 123, 125);
					if (clsEnd !== -1) {
						const transformedCls = transformWorkerEsmToAsyncBody(
							code.slice(afterWs, clsEnd),
							true,
						);
						let stmtEnd = skipWorkerWsAndComments(code, clsEnd);
						if (code.charCodeAt(stmtEnd) === 59) stmtEnd++;
						emit(
							wordStart,
							`${transformedCls} exports.${clsMatch[1]} = ${clsMatch[1]};`,
							stmtEnd,
						);
						i = stmtEnd;
						continue;
					}
				}
				emit(
					wordStart,
					`const ${clsMatch[1]} = exports.${clsMatch[1]} = `,
					afterWs,
				);
				i = afterWs;
				continue;
			}

			// export const|let|var ...
			const varMatch = /^(const|let|var)\b/.exec(restHead);
			if (varMatch) {
				const declEnd = findWorkerVarDeclEnd(code, afterWs);
				const kwLen = (/^(?:const|let|var)(?=\s|[{[])\s*/.exec(restHead) ?? [
					'',
				])[0].length;
				const names = extractWorkerVarDeclNames(code, afterWs + kwLen, declEnd);
				let assigns = '';
				for (let k = 0; k < names.length; k++) {
					const n = names[k];
					assigns =
						k === 0
							? `exports.${n} = ${n};`
							: `${assigns} exports.${n} = ${n};`;
				}
				const declBody = transformWorkerEsmToAsyncBody(
					code.slice(afterWs, declEnd),
					true,
				);
				const needsSemi = !declBody.trimEnd().endsWith(';');
				emit(
					wordStart,
					`${declBody}${needsSemi ? ';' : ''} ${assigns}`,
					declEnd,
				);
				i = declEnd;
				continue;
			}
			continue;
		}
		i++;
	}

	if (chunks.length === 0) return code;
	if (flushStart < len) chunks.push(code.slice(flushStart));
	return chunks.join('');
}

const HOST_STRUCTURED_CODEC = new Function(
	`return (${STRUCTURED_MSG_CODEC_SOURCE});`,
)() as {
	encode: (value: unknown, externalTable?: ExternalHandleTable) => string;
	decode: (serialized: string, externalTable?: ExternalHandleTable) => unknown;
};

function installStandardWorkerBuiltins(realm: StompRealm): void {
	const host = globalThis as Record<string, unknown>;
	const names = [
		'DOMException',
		'URL',
		'URLSearchParams',
		'TextEncoder',
		'TextDecoder',
		'AbortController',
		'AbortSignal',
		'Headers',
		'Request',
		'Response',
		'Blob',
		'File',
		'ReadableStream',
		'WritableStream',
		'TransformStream',
		'WebSocket',
		'WebAssembly',
		'structuredClone',
		'Event',
		'EventTarget',
		'MessageEvent',
		'ErrorEvent',
		'CloseEvent',
		'CustomEvent',
		'console',
	];
	realm.installGlobals((g) => {
		for (const name of names) {
			if (
				host[name] !== undefined &&
				!Object.prototype.hasOwnProperty.call(g, name)
			) {
				try {
					Object.defineProperty(g, name, {
						value: host[name],
						writable: true,
						configurable: true,
						enumerable: false,
					});
				} catch {
					// Ignore non-configurable properties on the realm global.
				}
			}
		}
	});
}

const WORKER_REALM_BOOTSTRAP = `
(function initWorkerRealm(
	onPostMessage,
	onPortPostMessage,
	onPortClose,
	onClose,
	onError,
	workerName,
	workerOrigin,
	workerScriptUrl,
	navigatorJson,
	hostSetTimeout,
	hostClearTimeout,
	hostSetInterval,
	hostClearInterval,
	hostPerfNow,
	hostGetRandomHex,
	hostAtob,
	hostBtoa,
	hostImportScripts
) {
	const msgCodec = ${STRUCTURED_MSG_CODEC_SOURCE};
	const listeners = new Map();
	const externalById = new Map();
	const externalToId = new WeakMap();
	const portStates = new WeakMap();
	const bridgedPortsById = new Map();
	let nextWorkerPortId = -1;

	function flushPortQueue(port) {
		const state = portStates.get(port);
		if (!state || state.closed || !state.started || state.flushing) return;
		state.flushing = true;
		const pump = () => {
			if (state.closed || !state.started) {
				state.flushing = false;
				return;
			}
			const head = state.queueHead || 0;
			if (head >= state.queue.length) {
				state.queue.length = 0;
				state.queueHead = 0;
				state.flushing = false;
				return;
			}
			const next = state.queue[head];
			const nextHead = head + 1;
			if (nextHead >= state.queue.length) {
				state.queue.length = 0;
				state.queueHead = 0;
			} else if (nextHead >= 64 && nextHead * 2 >= state.queue.length) {
				state.queue.splice(0, nextHead);
				state.queueHead = 0;
			} else {
				state.queueHead = nextHead;
			}
			if (!next) {
				state.flushing = false;
				return;
			}
			const ev = {
				type: 'message',
				data: next.data,
				isTrusted: true,
				origin: '',
				source: null,
				lastEventId: '',
				ports: next.ports,
				target: port,
				currentTarget: port,
			};
			if (typeof state.onmessage === 'function') {
				try {
					state.onmessage.call(port, ev);
				} catch (err) {
					onError(err instanceof Error ? err.message : String(err));
				}
			}
			const list = state.listeners.get('message');
			if (list) {
				for (const entry of list.slice()) {
					if (entry.once) {
						const idx = list.indexOf(entry);
						if (idx !== -1) list.splice(idx, 1);
					}
					try {
						entry.fn.call(port, ev);
					} catch (err) {
						onError(err instanceof Error ? err.message : String(err));
					}
				}
			}
			if (state.queueHead < state.queue.length) {
				queueMicrotask(pump);
			} else {
				state.queue.length = 0;
				state.queueHead = 0;
				state.flushing = false;
			}
		};
		queueMicrotask(pump);
	}

	function extractTransferPorts(transferOrOptions) {
		const raw = Array.isArray(transferOrOptions)
			? transferOrOptions
			: transferOrOptions &&
				  typeof transferOrOptions === 'object' &&
				  transferOrOptions.transfer &&
				  typeof transferOrOptions.transfer[Symbol.iterator] === 'function'
				? transferOrOptions.transfer
				: transferOrOptions &&
					  typeof transferOrOptions[Symbol.iterator] === 'function'
					? transferOrOptions
					: null;
		const ports = [];
		if (raw) {
			for (const item of raw) {
				if (item && portStates.has(item)) {
					ports.push(item);
				}
			}
		}
		return ports;
	}

	function resolveBridgedPort(portId) {
		let port = bridgedPortsById.get(portId);
		if (!port) {
			port = makePort();
			portStates.get(port).bridgeId = portId;
			bridgedPortsById.set(portId, port);
		}
		return port;
	}

	function bridgeOutgoingPort(port) {
		const state = portStates.get(port);
		if (!state) return undefined;
		if (state.transferredBridgeId !== undefined) {
			return state.transferredBridgeId;
		}
		if (state.bridgeId !== undefined) {
			const id = state.bridgeId;
			state.transferredBridgeId = id;
			state.closed = true;
			state.queue.length = 0;
			state.queueHead = 0;
			state.bridgeId = undefined;
			bridgedPortsById.delete(id);
			return id;
		}
		const id = nextWorkerPortId--;
		const peer = state.peer;
		const queued = state.queue.splice(state.queueHead || 0);
		state.queue.length = 0;
		state.queueHead = 0;
		state.transferredBridgeId = id;
		state.closed = true;
		state.peer = null;
		if (peer) {
			const peerState = portStates.get(peer);
			if (peerState && !peerState.closed) {
				peerState.peer = null;
				peerState.bridgeId = id;
				bridgedPortsById.set(id, peer);
			}
		}
		if (queued.length > 0) {
			queueMicrotask(() => {
				for (const item of queued) {
					const childIds = [];
					for (const p of item.ports) {
						const cid = bridgeOutgoingPort(p);
						if (typeof cid === 'number') childIds.push(cid);
					}
					onPortPostMessage(
						id,
						msgCodec.encode(item.data, realmExternalTable),
						childIds.length > 0 ? serializeIdList(childIds) : '',
					);
				}
			});
		}
		return id;
	}

	function serializeIdList(ids) {
		const n = ids.length;
		if (n === 1) return '[' + ids[0] + ']';
		let out = '[' + ids[0];
		for (let i = 1; i < n; i++) out += ',' + ids[i];
		return out + ']';
	}

	const realmExternalTable = {
		getId(value) {
			return externalToId.get(value);
		},
		resolve(id) {
			let handle = externalById.get(id);
			if (!handle) {
				handle = Object.freeze({ __stompExternalHandleId: id });
				externalById.set(id, handle);
				externalToId.set(handle, id);
			}
			return handle;
		},
		registerPort(value) {
			return bridgeOutgoingPort(value);
		},
		resolvePort(id) {
			return resolveBridgedPort(id);
		},
	};
	self.name = workerName;
	self.origin = workerOrigin;
	self.isSecureContext =
		typeof workerOrigin === 'string' &&
		(workerOrigin.startsWith('https://') ||
			workerOrigin.startsWith('http://localhost') ||
			workerOrigin.startsWith('http://127.0.0.1'));
	self.onmessage = null;
	self.onerror = null;
	self.onmessageerror = null;
	self.postMessage = function postMessage(data, transferOrOptions) {
		const transferPorts = extractTransferPorts(transferOrOptions);
		const portIds = [];
		for (const p of transferPorts) {
			const id = bridgeOutgoingPort(p);
			if (typeof id === 'number') portIds.push(id);
		}
		const serialized = msgCodec.encode(data, realmExternalTable);
		onPostMessage(serialized, portIds.length > 0 ? serializeIdList(portIds) : '');
	};
	self.close = function close() {
		onClose();
	};
	self.importScripts = function importScripts() {
		if (arguments.length === 0) return;
		const urls = [];
		for (let i = 0; i < arguments.length; i++) {
			urls.push(String(arguments[i]));
		}
		if (typeof hostImportScripts !== 'function') {
			const err = new Error(
				"Failed to execute 'importScripts' on 'WorkerGlobalScope': no synchronous script loader is configured.",
			);
			err.name = 'NetworkError';
			throw err;
		}
		const errMsg = hostImportScripts(JSON.stringify(urls));
		if (typeof errMsg === 'string' && errMsg.length > 0) {
			const colon = errMsg.indexOf(':');
			const name = colon !== -1 ? errMsg.slice(0, colon) : 'NetworkError';
			const message = colon !== -1 ? errMsg.slice(colon + 1) : errMsg;
			const err = new Error(message);
			err.name = name || 'NetworkError';
			throw err;
		}
	};
	self.addEventListener = function addEventListener(type, fn, options) {
		if (typeof fn !== 'function') return;
		const list = listeners.get(type) || [];
		if (!list.some((e) => e.fn === fn)) {
			list.push({
				fn,
				once: Boolean(options && typeof options === 'object' && options.once),
			});
		}
		listeners.set(type, list);
	};
	self.removeEventListener = function removeEventListener(type, fn) {
		const list = listeners.get(type);
		if (!list) return;
		const idx = list.findIndex((e) => e.fn === fn);
		if (idx !== -1) list.splice(idx, 1);
	};
	function WorkerGlobalScope() {}
	function DedicatedWorkerGlobalScope() {}
	DedicatedWorkerGlobalScope.prototype = Object.create(WorkerGlobalScope.prototype);
	DedicatedWorkerGlobalScope.prototype.constructor = DedicatedWorkerGlobalScope;
	self.WorkerGlobalScope = WorkerGlobalScope;
	self.DedicatedWorkerGlobalScope = DedicatedWorkerGlobalScope;
	function WorkerNavigator() {}
	const navData = (() => {
		try {
			return JSON.parse(navigatorJson || '{}') || {};
		} catch {
			return {};
		}
	})();
	const workerNav = Object.create(WorkerNavigator.prototype);
	const navDefaults = {
		userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
		appVersion: '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
		appName: 'Netscape',
		appCodeName: 'Mozilla',
		platform: 'Win32',
		product: 'Gecko',
		productSub: '20030107',
		vendor: 'Google Inc.',
		language: 'en-US',
		languages: ['en-US', 'en'],
		hardwareConcurrency: 8,
		deviceMemory: 8,
		maxTouchPoints: 0,
		onLine: true,
		webdriver: false,
	};
	const mergedNav = navData ? { ...navDefaults, ...navData } : navDefaults;
	if (Array.isArray(mergedNav.languages)) {
		mergedNav.languages = Object.freeze(mergedNav.languages.slice());
	}
	for (const k in mergedNav) {
		if (!Object.prototype.hasOwnProperty.call(mergedNav, k)) continue;
		const v = mergedNav[k];
		Object.defineProperty(WorkerNavigator.prototype, k, {
			get() { return v; },
			enumerable: true,
			configurable: true,
		});
	}
	self.WorkerNavigator = WorkerNavigator;
	self.navigator = workerNav;
	function WorkerLocation() {}
	const locObj = Object.create(WorkerLocation.prototype);
	let parsedHref = String(workerScriptUrl || workerOrigin || 'about:blank');
	let proto = 'https:', host = '', hostname = '', port = '', pathname = '/', search = '', hash = '';
	try {
		const m = /^([a-z][a-z0-9+.-]*:)(?:\\/\\/([^\\/?#]*))?([^?#]*)(\\?[^#]*)?(#.*)?$/i.exec(parsedHref);
		if (m) {
			proto = m[1] || proto;
			host = m[2] || '';
			const colon = host.lastIndexOf(':');
			if (colon !== -1 && !host.endsWith(']')) {
				hostname = host.slice(0, colon);
				port = host.slice(colon + 1);
			} else {
				hostname = host;
			}
			pathname = m[3] || '/';
			search = m[4] || '';
			hash = m[5] || '';
		}
	} catch {
		/* Keep default location fields if URL regex parsing fails. */
	}
	Object.defineProperties(locObj, {
		href: { value: parsedHref, enumerable: true },
		origin: { value: workerOrigin, enumerable: true },
		protocol: { value: proto, enumerable: true },
		host: { value: host, enumerable: true },
		hostname: { value: hostname, enumerable: true },
		port: { value: port, enumerable: true },
		pathname: { value: pathname, enumerable: true },
		search: { value: search, enumerable: true },
		hash: { value: hash, enumerable: true },
		toString: { value: function toString() { return parsedHref; } },
	});
	self.WorkerLocation = WorkerLocation;
	self.location = locObj;
	self.performance = {
		timeOrigin: Date.now() - hostPerfNow(),
		now: function now() { return hostPerfNow(); },
	};
	self.setTimeout = function setTimeout(fn, ms) {
		let cb;
		if (typeof fn === 'function') {
			const argc = arguments.length;
			if (argc <= 2) {
				cb = () => fn.call(self);
			} else {
				const args = new Array(argc - 2);
				for (let i = 2; i < argc; i++) args[i - 2] = arguments[i];
				cb = () => fn.apply(self, args);
			}
		} else {
			cb = () => (0, eval)(String(fn));
		}
		return hostSetTimeout(cb, Number(ms) || 0);
	};
	self.clearTimeout = function clearTimeout(id) { hostClearTimeout(Number(id) || 0); };
	self.setInterval = function setInterval(fn, ms) {
		let cb;
		if (typeof fn === 'function') {
			const argc = arguments.length;
			if (argc <= 2) {
				cb = () => fn.call(self);
			} else {
				const args = new Array(argc - 2);
				for (let i = 2; i < argc; i++) args[i - 2] = arguments[i];
				cb = () => fn.apply(self, args);
			}
		} else {
			cb = () => (0, eval)(String(fn));
		}
		return hostSetInterval(cb, Number(ms) || 0);
	};
	self.clearInterval = function clearInterval(id) { hostClearInterval(Number(id) || 0); };
	self.atob = function atob(s) { return hostAtob(String(s)); };
	self.btoa = function btoa(s) { return hostBtoa(String(s)); };
	function MessagePort() {
		throw new TypeError('Illegal constructor');
	}
	MessagePort.prototype.start = function start() {
		const state = portStates.get(this);
		if (!state || state.closed) return;
		state.started = true;
		flushPortQueue(this);
	};
	MessagePort.prototype.close = function close() {
		const state = portStates.get(this);
		if (!state) return;
		const bid = state.bridgeId;
		state.closed = true;
		state.queue.length = 0;
		state.queueHead = 0;
		state.peer = null;
		state.bridgeId = undefined;
		if (bid !== undefined) {
			bridgedPortsById.delete(bid);
			onPortClose(bid);
		}
	};
	MessagePort.prototype.postMessage = function postMessage(data, transferOrOptions) {
		const state = portStates.get(this);
		if (!state || state.closed) return;
		const ports = extractTransferPorts(transferOrOptions);
		if (state.bridgeId !== undefined) {
			const portIds = [];
			for (const p of ports) {
				const id = bridgeOutgoingPort(p);
				if (typeof id === 'number') portIds.push(id);
			}
			const serialized = msgCodec.encode(data, realmExternalTable);
			onPortPostMessage(
				state.bridgeId,
				serialized,
				portIds.length > 0 ? serializeIdList(portIds) : '',
			);
			return;
		}
		if (!state.peer) return;
		const peer = state.peer;
		const peerState = portStates.get(peer);
		if (!peerState || peerState.closed) return;
		peerState.queue.push({ data, ports });
		flushPortQueue(peer);
	};
	MessagePort.prototype.addEventListener = function addEventListener(type, fn, options) {
		const state = portStates.get(this);
		if (!state || typeof fn !== 'function') return;
		const list = state.listeners.get(type) || [];
		if (!list.some((e) => e.fn === fn)) {
			list.push({
				fn,
				once: Boolean(options && typeof options === 'object' && options.once),
			});
		}
		state.listeners.set(type, list);
	};
	MessagePort.prototype.removeEventListener = function removeEventListener(type, fn) {
		const state = portStates.get(this);
		if (!state) return;
		const list = state.listeners.get(type);
		if (!list) return;
		const idx = list.findIndex((e) => e.fn === fn);
		if (idx !== -1) list.splice(idx, 1);
	};
	MessagePort.prototype.dispatchEvent = function dispatchEvent(ev) {
		const state = portStates.get(this);
		if (!state || !ev || typeof ev.type !== 'string') return false;
		const handler = state['on' + ev.type];
		if (typeof handler === 'function') handler.call(this, ev);
		const list = state.listeners.get(ev.type);
		if (list) {
			for (const entry of list.slice()) {
				if (entry.once) {
					const idx = list.indexOf(entry);
					if (idx !== -1) list.splice(idx, 1);
				}
				entry.fn.call(this, ev);
			}
		}
		return true;
	};
	Object.defineProperty(MessagePort.prototype, 'onmessage', {
		enumerable: true,
		configurable: true,
		get() {
			const state = portStates.get(this);
			return state ? state.onmessage : null;
		},
		set(fn) {
			const state = portStates.get(this);
			if (!state) return;
			state.onmessage = typeof fn === 'function' ? fn : null;
			if (state.onmessage) {
				state.started = true;
				flushPortQueue(this);
			}
		},
	});
	Object.defineProperty(MessagePort.prototype, 'onmessageerror', {
		enumerable: true,
		configurable: true,
		get() {
			const state = portStates.get(this);
			return state ? state.onmessageerror : null;
		},
		set(fn) {
			const state = portStates.get(this);
			if (!state) return;
			state.onmessageerror = typeof fn === 'function' ? fn : null;
		},
	});
	function makePort() {
		const p = Object.create(MessagePort.prototype);
		portStates.set(p, {
			peer: null,
			bridgeId: undefined,
			transferredBridgeId: undefined,
			queue: [],
			started: false,
			closed: false,
			flushing: false,
			onmessage: null,
			onmessageerror: null,
			listeners: new Map(),
		});
		return p;
	}
	function MessageChannel() {
		const p1 = makePort();
		const p2 = makePort();
		portStates.get(p1).peer = p2;
		portStates.get(p2).peer = p1;
		this.port1 = p1;
		this.port2 = p2;
	}
	self.MessagePort = MessagePort;
	self.MessageChannel = MessageChannel;
	self.crypto = {
		getRandomValues: function getRandomValues(arr) {
			if (!arr || typeof arr.byteLength !== 'number') {
				throw new TypeError('Expected TypedArray');
			}
			const hex = hostGetRandomHex(arr.byteLength);
			const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
			for (let i = 0; i < view.length; i++) {
				const p = i * 2;
				if (p + 1 >= hex.length) {
					view[i] = 0;
					continue;
				}
				const hi = hex.charCodeAt(p);
				const lo = hex.charCodeAt(p + 1);
				view[i] =
					(((hi <= 57 ? hi - 48 : (hi | 32) - 87) << 4) |
						(lo <= 57 ? lo - 48 : (lo | 32) - 87)) &
					255;
			}
			return arr;
		},
	};
	return function deliver(kind, portId, serialized, transferPortIdsJson) {
		try {
			if (kind === 2) {
				const port = bridgedPortsById.get(portId);
				if (port) {
					const st = portStates.get(port);
					if (st) {
						st.closed = true;
						st.queue.length = 0;
						st.bridgeId = undefined;
					}
					bridgedPortsById.delete(portId);
				}
				return;
			}
			const data = msgCodec.decode(serialized, realmExternalTable);
			const ports = [];
			if (typeof transferPortIdsJson === 'string' && transferPortIdsJson.length > 0) {
				try {
					const ids = JSON.parse(transferPortIdsJson);
					if (Array.isArray(ids)) {
						for (let i = 0; i < ids.length; i++) {
							if (typeof ids[i] === 'number') {
								ports.push(resolveBridgedPort(ids[i]));
							}
						}
					}
				} catch (_err) {
					// Ignore malformed transfer id list.
				}
			}
			if (kind === 1) {
				const port = resolveBridgedPort(portId);
				const st = portStates.get(port);
				if (!st || st.closed) return;
				st.queue.push({ data, ports });
				flushPortQueue(port);
				return;
			}
			const ev = {
				type: 'message',
				data,
				isTrusted: true,
				origin: '',
				source: null,
				lastEventId: '',
				ports,
			};
			if (typeof self.onmessage === 'function') {
				self.onmessage(ev);
			}
			const list = listeners.get('message');
			if (list) {
				for (const entry of list.slice()) {
					if (entry.once) {
						const idx = list.indexOf(entry);
						if (idx !== -1) list.splice(idx, 1);
					}
					entry.fn(ev);
				}
			}
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		}
	};
})
`;

export class VirtualWorker extends VirtualEventTarget {
	readonly scriptURL: string;
	readonly origin: string;
	readonly name: string;
	onmessage: ((ev: VirtualMessageEvent) => void) | null = null;
	onerror: ((ev: VirtualErrorEvent) => void) | null = null;
	onmessageerror: ((ev: VirtualMessageEvent) => void) | null = null;

	#terminated = false;
	#ready = false;
	#pendingMessages: Array<{ data: unknown; ports: HostPortLike[] }> = [];
	#realm: StompRealm | null = null;
	#deliverToRealm:
		| ((
				kind: number,
				portId: number,
				serialized: string,
				transferPortIdsJson: string,
		  ) => void)
		| null = null;
	#externalHandles = new Map<number, unknown>();
	#externalHandleIds = new WeakMap<object, number>();
	#nextExternalHandleId = 1;
	#nextBridgePortId = 1;
	#bridgedHostPorts = new Map<number, HostPortLike>();
	#hostPortListeners = new Map<number, (ev: unknown) => void>();
	#hostPortToId = new WeakMap<object, number>();
	#exposedHostPorts = new Map<number, VirtualMessagePort>();
	#moduleCache = new Map<string, Record<string, unknown>>();
	#modulePending = new Map<string, Promise<Record<string, unknown>>>();
	#workerOptions: VirtualWorkerOptions | undefined = undefined;
	#externalTable: ExternalHandleTable = {
		getId: (value: unknown) =>
			value && typeof value === 'object'
				? this.#externalHandleIds.get(value)
				: undefined,
		register: (value: unknown) => {
			if (value && typeof value === 'object') {
				const existing = this.#externalHandleIds.get(value);
				if (existing !== undefined) return existing;
				const id = this.#nextExternalHandleId++;
				this.#externalHandles.set(id, value);
				this.#externalHandleIds.set(value, id);
				return id;
			}
			const id = this.#nextExternalHandleId++;
			this.#externalHandles.set(id, value);
			return id;
		},
		resolve: (id: number) => this.#externalHandles.get(id),
		registerPort: (value: unknown) =>
			isHostPortLike(value) ? this.#bridgeHostPort(value) : undefined,
		resolvePort: (id: number) => this.#resolveIncomingPort(id),
	};
	#executorHandler: ((data: unknown) => void) | null = null;
	#executorHandle: VirtualWorkerExecutorHandle | null = null;
	#pinnedBlob: Blob | undefined = undefined;
	#timers = new Map<number, ReturnType<typeof setTimeout>>();
	#intervals = new Map<number, ReturnType<typeof setInterval>>();
	#nextTimerId = 1;

	constructor(scriptURL: string | URL, options?: VirtualWorkerOptions) {
		super();
		const creatorOrigin = normalizeOrigin(
			options?.origin ?? 'https://example.invalid',
		);
		this.origin = creatorOrigin;
		this.name = String(options?.name ?? '');

		const rawUrl =
			scriptURL instanceof URL ? scriptURL.href : String(scriptURL);
		const resolved = new URL(rawUrl, `${creatorOrigin}/`);
		if (
			resolved.protocol !== 'blob:' &&
			resolved.protocol !== 'data:' &&
			resolved.origin !== creatorOrigin
		) {
			throw createDOMException(
				`Failed to construct 'Worker': Script at '${resolved.href}' cannot be accessed from origin '${creatorOrigin}'.`,
				'SecurityError',
			);
		}
		this.scriptURL = resolved.href;
		this.#workerOptions = options;
		const resolveBlobUrl =
			resolved.protocol === 'blob:' ? options?.resolveBlobUrl : undefined;
		if (resolveBlobUrl) {
			this.#pinnedBlob = resolveBlobUrl(this.scriptURL);
		}

		const executor = options?.executor;
		if (executor) {
			this.#startWithExecutor(executor);
		} else {
			this.#startWithStompRealm(options);
		}
	}

	get terminated(): boolean {
		return this.#terminated;
	}

	postMessage(data: unknown, transfer?: unknown): void {
		if (this.#terminated) return;
		const cloned = cloneValue(data);
		const ports = extractTransferHostPorts(transfer);
		if (!this.#ready) {
			this.#pendingMessages.push({ data: cloned, ports });
			return;
		}
		this.#deliver(cloned, ports);
	}

	terminate(): void {
		if (this.#terminated) return;
		this.#terminated = true;
		this.#pendingMessages = [];
		this.#deliverToRealm = null;
		this.#externalHandles.clear();
		for (const [portId, port] of this.#bridgedHostPorts.entries()) {
			const listener = this.#hostPortListeners.get(portId);
			if (listener) {
				try {
					port.removeEventListener('message', listener);
				} catch {
					// Ignore port cleanup errors during worker termination.
				}
			}
		}
		this.#bridgedHostPorts.clear();
		this.#hostPortListeners.clear();
		this.#exposedHostPorts.clear();
		this.#moduleCache.clear();
		this.#modulePending.clear();
		this.#executorHandler = null;
		this.#pinnedBlob = undefined;
		for (const t of this.#timers.values()) clearTimeout(t);
		this.#timers.clear();
		for (const i of this.#intervals.values()) clearInterval(i);
		this.#intervals.clear();
		if (this.#executorHandle) {
			try {
				this.#executorHandle.terminate();
			} catch {
				// Ignore executor termination errors during teardown.
			} finally {
				this.#executorHandle = null;
			}
		}
		if (this.#realm) {
			try {
				this.#realm.dispose();
			} catch {
				// Ignore realm dispose errors during teardown.
			} finally {
				this.#realm = null;
			}
		}
	}

	#bridgeHostPort(port: HostPortLike): number {
		const existing = this.#hostPortToId.get(port);
		if (existing !== undefined && this.#bridgedHostPorts.has(existing)) {
			return existing;
		}
		const id = this.#nextBridgePortId++;
		this.#bridgedHostPorts.set(id, port);
		this.#hostPortToId.set(port, id);
		const onMessage = (ev: unknown) => {
			if (this.#terminated || !this.#deliverToRealm) return;
			const msgEv = ev as { data?: unknown; ports?: readonly unknown[] };
			const childIds: number[] = [];
			if (Array.isArray(msgEv?.ports)) {
				for (const child of msgEv.ports) {
					if (isHostPortLike(child)) {
						childIds.push(this.#bridgeHostPort(child));
					}
				}
			}
			try {
				const serialized = HOST_STRUCTURED_CODEC.encode(
					msgEv?.data,
					this.#externalTable,
				);
				this.#deliverToRealm(
					1,
					id,
					serialized,
					childIds.length > 0 ? serializeIdList(childIds) : '',
				);
			} catch (err) {
				this.#emitError(err);
			}
		};
		this.#hostPortListeners.set(id, onMessage);
		port.addEventListener('message', onMessage);
		port.start();
		return id;
	}

	#resolveIncomingPort(
		id: number,
	): VirtualMessagePort | HostPortLike | undefined {
		const existingExposed = this.#exposedHostPorts.get(id);
		if (existingExposed) return existingExposed;
		if (id > 0) {
			const hostPort = this.#bridgedHostPorts.get(id);
			if (hostPort) {
				const listener = this.#hostPortListeners.get(id);
				if (listener) {
					try {
						hostPort.removeEventListener('message', listener);
					} catch {
						// Ignore listener removal errors.
					}
					this.#hostPortListeners.delete(id);
				}
				this.#bridgedHostPorts.delete(id);
				return hostPort;
			}
		}
		const { port1: exposed, port2: bridgeEnd } = createVirtualMessageChannel();
		this.#exposedHostPorts.set(id, exposed);
		this.#bridgedHostPorts.set(id, bridgeEnd);
		this.#hostPortToId.set(bridgeEnd, id);
		const onMessage = (ev: unknown) => {
			if (this.#terminated || !this.#deliverToRealm) return;
			const msgEv = ev as { data?: unknown; ports?: readonly unknown[] };
			const childIds: number[] = [];
			if (Array.isArray(msgEv?.ports)) {
				for (const child of msgEv.ports) {
					if (isHostPortLike(child)) {
						childIds.push(this.#bridgeHostPort(child));
					}
				}
			}
			try {
				const serialized = HOST_STRUCTURED_CODEC.encode(
					msgEv?.data,
					this.#externalTable,
				);
				this.#deliverToRealm(
					1,
					id,
					serialized,
					childIds.length > 0 ? serializeIdList(childIds) : '',
				);
			} catch (err) {
				this.#emitError(err);
			}
		};
		this.#hostPortListeners.set(id, onMessage);
		bridgeEnd.addEventListener('message', onMessage);
		bridgeEnd.start();
		return exposed;
	}

	#resolveIncomingPortIds(transferPortIdsJson: string): VirtualMessagePort[] {
		const ports: VirtualMessagePort[] = [];
		if (
			typeof transferPortIdsJson !== 'string' ||
			transferPortIdsJson.length === 0
		) {
			return ports;
		}
		try {
			const ids = JSON.parse(transferPortIdsJson);
			if (Array.isArray(ids)) {
				for (const id of ids) {
					if (typeof id === 'number') {
						const port = this.#resolveIncomingPort(id);
						if (port) ports.push(port as VirtualMessagePort);
					}
				}
			}
		} catch {
			// Ignore malformed transfer id list.
		}
		return ports;
	}

	#deliver(data: unknown, ports: HostPortLike[] = []): void {
		if (this.#terminated) return;
		queueMicrotask(() => {
			if (this.#terminated) return;
			if (this.#deliverToRealm) {
				try {
					const portIds: number[] = [];
					for (const port of ports) {
						portIds.push(this.#bridgeHostPort(port));
					}
					const serialized = HOST_STRUCTURED_CODEC.encode(
						data,
						this.#externalTable,
					);
					this.#deliverToRealm(
						0,
						0,
						serialized,
						portIds.length > 0 ? serializeIdList(portIds) : '',
					);
				} catch (err) {
					this.#emitError(err);
				}
				return;
			}
			if (this.#executorHandler) {
				try {
					this.#executorHandler(data);
				} catch (err) {
					this.#emitError(err);
				}
			}
		});
	}

	#flushPending(): void {
		this.#ready = true;
		const queued = this.#pendingMessages.splice(0);
		for (const msg of queued) {
			this.#deliver(msg.data, msg.ports);
		}
	}

	async #loadModuleSource(resolvedUrl: string): Promise<string> {
		const options = this.#workerOptions;
		const resolveBlobUrl = resolvedUrl.startsWith('blob:')
			? options?.resolveBlobUrl
			: undefined;
		if (resolveBlobUrl) {
			const blob = resolveBlobUrl(resolvedUrl);
			if (blob) return await blob.text();
		}
		const scriptLoader = options?.scriptLoader;
		if (typeof scriptLoader === 'function') {
			return await scriptLoader(resolvedUrl);
		}
		const fetchFn = options?.fetchFn ?? options?.realmOptions?.network?.fetch;
		if (typeof fetchFn === 'function') {
			const res = await fetchFn(resolvedUrl);
			if (!res.ok) {
				throw new TypeError(
					`Failed to fetch dynamically imported module: ${resolvedUrl} (HTTP ${res.status})`,
				);
			}
			return await res.text();
		}
		throw new TypeError(
			`Failed to fetch dynamically imported module: ${resolvedUrl}`,
		);
	}

	async #loadAndEvaluateModule(
		specifier: string,
		referrerUrl: string,
		ancestors: Set<string>,
	): Promise<Record<string, unknown>> {
		if (this.#terminated || !this.#realm) {
			return {};
		}
		const resolvedUrl = new URL(specifier, referrerUrl || this.scriptURL).href;
		if (ancestors.has(resolvedUrl)) {
			return this.#moduleCache.get(resolvedUrl) ?? {};
		}
		const pending = this.#modulePending.get(resolvedUrl);
		if (pending) return pending;
		const cached = this.#moduleCache.get(resolvedUrl);
		if (cached) return cached;

		const exportsObj: Record<string, unknown> = {};
		Object.defineProperty(exportsObj, Symbol.toStringTag, {
			value: 'Module',
			configurable: true,
		});
		this.#moduleCache.set(resolvedUrl, exportsObj);

		const runPromise = (async (): Promise<Record<string, unknown>> => {
			try {
				const source = await this.#loadModuleSource(resolvedUrl);
				if (this.#terminated || !this.#realm) {
					return exportsObj;
				}
				const nextAncestors = new Set(ancestors);
				nextAncestors.add(resolvedUrl);
				await this.#evaluateModuleSource(
					source,
					resolvedUrl,
					exportsObj,
					nextAncestors,
				);
				return exportsObj;
			} catch (err) {
				this.#moduleCache.delete(resolvedUrl);
				throw err;
			}
		})();

		this.#modulePending.set(resolvedUrl, runPromise);
		try {
			return await runPromise;
		} finally {
			this.#modulePending.delete(resolvedUrl);
		}
	}

	async #evaluateModuleSource(
		source: string,
		moduleUrl: string,
		exportsObj: Record<string, unknown>,
		ancestors: Set<string>,
	): Promise<void> {
		if (this.#terminated || !this.#realm) return;
		const transformed = transformWorkerEsmToAsyncBody(source);
		let modPromise: Promise<void> | null = null;
		const ctxKey = '__stompModCtx__';

		this.#realm.installGlobals((g) => {
			Object.defineProperty(g, ctxKey, {
				value: {
					exports: exportsObj,
					importFn: (spec: unknown) =>
						this.#loadAndEvaluateModule(String(spec), moduleUrl, ancestors),
					importMeta: {
						url: moduleUrl,
						resolve: (spec: unknown) => new URL(String(spec), moduleUrl).href,
					},
					setPromise: (p: Promise<void>) => {
						modPromise = p;
					},
				},
				writable: true,
				configurable: true,
				enumerable: false,
			});
		});

		const wrapper = `(function(__ctx){
	delete globalThis.${ctxKey};
	__ctx.setPromise((async function(exports, __import, __importMeta) {
		'use strict';
		${transformed}
	})(__ctx.exports, __ctx.importFn, __ctx.importMeta));
})(globalThis.${ctxKey});\nundefined;`;

		try {
			this.#realm.evaluate(wrapper);
		} finally {
			if (this.#realm && !this.#terminated) {
				try {
					this.#realm.installGlobals((g) => {
						delete g[ctxKey];
					});
				} catch {
					// Ignore cleanup if realm was disposed during evaluation.
				}
			}
		}
		if (modPromise) {
			await modPromise;
		}
	}

	#emitError(err: unknown): void {
		if (this.#terminated) return;
		const message = err instanceof Error ? err.message : String(err);
		const ev = new VirtualErrorEvent('error', {
			message,
			filename: this.scriptURL,
			error: err,
		});
		const hadHandler =
			typeof (this as { onerror?: unknown }).onerror === 'function';
		this.dispatchEvent(ev);
		if (
			!hadHandler &&
			typeof console !== 'undefined' &&
			typeof console.error === 'function'
		) {
			console.error(
				`[VirtualWorker] unhandled worker error (${this.scriptURL}):`,
				err,
			);
		}
	}

	#startWithExecutor(executor: VirtualWorkerExecutor): void {
		const ctx: VirtualWorkerExecutorContext = {
			scriptURL: this.scriptURL,
			origin: this.origin,
			name: this.name,
			postMessage: (data: unknown) => {
				if (this.#terminated) return;
				const cloned = cloneValue(data);
				queueMicrotask(() => {
					if (this.#terminated) return;
					this.dispatchEvent(
						new VirtualMessageEvent('message', {
							data: cloned,
							origin: this.origin,
						}),
					);
				});
			},
			onMessage: (handler: (data: unknown) => void) => {
				this.#executorHandler = handler;
			},
			close: () => {
				this.terminate();
			},
		};

		Promise.resolve()
			.then(() => executor(ctx))
			.then((handle) => {
				if (this.#terminated) {
					try {
						handle?.terminate();
					} catch {
						// Ignore worker termination errors after early terminate.
					}
					return;
				}
				this.#executorHandle = handle ?? null;
				this.#flushPending();
			})
			.catch((err) => {
				this.#emitError(err);
			});
	}

	#startWithStompRealm(options?: VirtualWorkerOptions): void {
		const scriptSource = options?.scriptSource;
		const scriptLoader = options?.scriptLoader;
		const syncScriptLoader = options?.syncScriptLoader;
		const realmOptions = options?.realmOptions;
		const fetchFn = options?.fetchFn;
		const navigatorSnapshot = options?.navigatorSnapshot;
		const loadSource = async (): Promise<string> => {
			if (scriptSource !== undefined) {
				return scriptSource;
			}
			if (this.#pinnedBlob) {
				return await this.#pinnedBlob.text();
			}
			if (scriptLoader) {
				return await scriptLoader(this.scriptURL);
			}
			throw createDOMException(
				`No scriptSource or scriptLoader provided for worker ${this.scriptURL}.`,
				'NetworkError',
			);
		};

		Promise.resolve()
			.then(() => loadSource())
			.then((source) => {
				if (this.#terminated) return;
				const opts: StompRealmOptions = {
					...realmOptions,
					origin: this.origin,
					url: this.scriptURL,
				};
				if (fetchFn && !realmOptions?.network) {
					opts.network = { fetch: fetchFn };
				}
				const realm = new StompRealm(opts);
				this.#realm = realm;
				installStandardWorkerBuiltins(realm);
				realm.installGlobals((g) => {
					Object.defineProperty(g, '__stompDynImport__', {
						value: (referrerUrl: string) => (spec: unknown) =>
							this.#loadAndEvaluateModule(
								String(spec),
								referrerUrl || this.scriptURL,
								new Set<string>(),
							),
						writable: true,
						configurable: true,
						enumerable: false,
					});
				});

				const initFn = realm.evaluate(WORKER_REALM_BOOTSTRAP) as (
					onPost: (serialized: string, transferPortIdsJson: string) => void,
					onPortPost: (
						portId: number,
						serialized: string,
						transferPortIdsJson: string,
					) => void,
					onPortClose: (portId: number) => void,
					onClose: () => void,
					onError: (msg: string) => void,
					name: string,
					origin: string,
					scriptUrl: string,
					navigatorJson: string,
					hostSetTimeout: (cb: () => void, ms: number) => number,
					hostClearTimeout: (id: number) => void,
					hostSetInterval: (cb: () => void, ms: number) => number,
					hostClearInterval: (id: number) => void,
					hostPerfNow: () => number,
					hostGetRandomHex: (len: number) => string,
					hostAtob: (s: string) => string,
					hostBtoa: (s: string) => string,
					hostImportScripts: (urlsJson: string) => string,
				) => (
					kind: number,
					portId: number,
					serialized: string,
					transferPortIdsJson: string,
				) => void;

				let navJson = '{}';
				if (navigatorSnapshot) {
					try {
						navJson = JSON.stringify(navigatorSnapshot);
					} catch {
						navJson = '{}';
					}
				}
				const startedAt =
					typeof performance !== 'undefined' &&
					typeof performance.now === 'function'
						? performance.now()
						: Date.now();
				const deliver = initFn(
					(serialized: string, transferPortIdsJson: string) => {
						if (this.#terminated) return;
						let parsed: unknown;
						try {
							parsed = HOST_STRUCTURED_CODEC.decode(
								serialized,
								this.#externalTable,
							);
						} catch {
							parsed = serialized;
						}
						const ports = this.#resolveIncomingPortIds(transferPortIdsJson);
						queueMicrotask(() => {
							if (this.#terminated) return;
							this.dispatchEvent(
								new VirtualMessageEvent('message', {
									data: parsed,
									origin: '',
									source: null,
									ports,
								}),
							);
						});
					},
					(portId: number, serialized: string, transferPortIdsJson: string) => {
						if (this.#terminated) return;
						const hostPort = this.#bridgedHostPorts.get(portId);
						if (!hostPort) return;
						let parsed: unknown;
						try {
							parsed = HOST_STRUCTURED_CODEC.decode(
								serialized,
								this.#externalTable,
							);
						} catch {
							parsed = serialized;
						}
						const ports = this.#resolveIncomingPortIds(transferPortIdsJson);
						try {
							hostPort.postMessage(parsed, ports);
						} catch (err) {
							this.#emitError(err);
						}
					},
					(portId: number) => {
						const hostPort = this.#bridgedHostPorts.get(portId);
						if (!hostPort) return;
						const listener = this.#hostPortListeners.get(portId);
						if (listener) {
							try {
								hostPort.removeEventListener('message', listener);
							} catch {
								// Ignore listener removal errors.
							}
							this.#hostPortListeners.delete(portId);
						}
						this.#bridgedHostPorts.delete(portId);
						try {
							hostPort.close();
						} catch {
							// Ignore port close errors.
						}
					},
					() => {
						this.terminate();
					},
					(msg: string) => {
						this.#emitError(new Error(msg));
					},
					this.name,
					this.origin,
					this.scriptURL,
					navJson,
					(cb: () => void, ms: number) => {
						if (this.#terminated) return 0;
						const id = this.#nextTimerId++;
						const handle = setTimeout(
							() => {
								this.#timers.delete(id);
								if (this.#terminated) return;
								try {
									cb();
								} catch (err) {
									this.#emitError(err);
								}
							},
							Number.isFinite(ms)
								? Math.max(0, Math.min(0x7fffffff, Math.trunc(ms)))
								: 0,
						);
						this.#timers.set(id, handle);
						return id;
					},
					(id: number) => {
						const handle = this.#timers.get(id);
						if (handle !== undefined) {
							clearTimeout(handle);
							this.#timers.delete(id);
						}
					},
					(cb: () => void, ms: number) => {
						if (this.#terminated) return 0;
						const id = this.#nextTimerId++;
						const handle = setInterval(
							() => {
								if (this.#terminated) return;
								try {
									cb();
								} catch (err) {
									this.#emitError(err);
								}
							},
							Number.isFinite(ms)
								? Math.max(10, Math.min(0x7fffffff, Math.trunc(ms)))
								: 10,
						);
						this.#intervals.set(id, handle);
						return id;
					},
					(id: number) => {
						const handle = this.#intervals.get(id);
						if (handle !== undefined) {
							clearInterval(handle);
							this.#intervals.delete(id);
						}
					},
					() =>
						typeof performance !== 'undefined' &&
						typeof performance.now === 'function'
							? Math.max(0, performance.now() - startedAt)
							: Math.max(0, Date.now() - startedAt),
					(len: number) => {
						const n = Math.max(0, Math.min(65536, len | 0));
						const bytes = new Uint8Array(n);
						if (
							typeof crypto !== 'undefined' &&
							typeof crypto.getRandomValues === 'function'
						) {
							crypto.getRandomValues(bytes);
						} else {
							for (let i = 0; i < n; i++) {
								bytes[i] = Math.floor(Math.random() * 256);
							}
						}
						let hex = '';
						for (let i = 0; i < n; i++) hex += IDB_HEX_LUT[bytes[i]!];
						return hex;
					},
					(s: string) => (typeof atob === 'function' ? atob(s) : ''),
					(s: string) => (typeof btoa === 'function' ? btoa(s) : ''),
					(urlsJson: string) => {
						if (this.#terminated) return '';
						let rawUrls: string[] = [];
						try {
							const parsed = JSON.parse(urlsJson);
							if (Array.isArray(parsed)) {
								rawUrls = parsed.map((u) => String(u));
							}
						} catch {
							return "SyntaxError:Failed to execute 'importScripts' on 'WorkerGlobalScope': Invalid URL list.";
						}
						const resolvedUrls: string[] = [];
						for (const raw of rawUrls) {
							try {
								resolvedUrls.push(new URL(raw, this.scriptURL).href);
							} catch {
								return `SyntaxError:Failed to execute 'importScripts' on 'WorkerGlobalScope': The URL '${raw}' is invalid.`;
							}
						}
						const sources: string[] = [];
						for (const resolvedUrl of resolvedUrls) {
							try {
								let loaded: unknown;
								if (typeof syncScriptLoader === 'function') {
									loaded = syncScriptLoader(resolvedUrl);
								} else if (typeof scriptLoader === 'function') {
									loaded = scriptLoader(resolvedUrl);
								} else {
									return `NetworkError:Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at '${resolvedUrl}' failed to load (no synchronous script loader).`;
								}
								if (typeof loaded === 'string') {
									sources.push(loaded);
								} else {
									if (
										loaded &&
										typeof (loaded as Promise<unknown>).catch === 'function'
									) {
										(loaded as Promise<unknown>).catch(() => {});
									}
									return `NetworkError:Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at '${resolvedUrl}' failed to load (loader is asynchronous).`;
								}
							} catch (err) {
								const msg = err instanceof Error ? err.message : String(err);
								const name =
									err instanceof Error && err.name ? err.name : 'NetworkError';
								return `${name}:Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at '${resolvedUrl}' failed to load (${msg}).`;
							}
						}
						for (let idx = 0; idx < sources.length; idx++) {
							if (this.#terminated || !this.#realm) break;
							const chunkUrl = resolvedUrls[idx] ?? this.scriptURL;
							const chunk = sources[idx]!;
							const rewrittenChunk = chunk.includes('import')
								? rewriteWorkerClassicDynamicImports(
										chunk,
										`globalThis.__stompDynImport__(${JSON.stringify(chunkUrl)})`,
									)
								: chunk;
							this.#realm.evaluate(`${rewrittenChunk}\n;undefined;`);
						}
						return '';
					},
				);

				this.#deliverToRealm = deliver;
				if (options?.type === 'module') {
					const entryExports: Record<string, unknown> = {};
					Object.defineProperty(entryExports, Symbol.toStringTag, {
						value: 'Module',
						configurable: true,
					});
					this.#moduleCache.set(this.scriptURL, entryExports);
					return this.#evaluateModuleSource(
						source,
						this.scriptURL,
						entryExports,
						new Set([this.scriptURL]),
					).then(() => {
						if (!this.#terminated) {
							this.#flushPending();
						}
					});
				}
				const rewrittenSource = source.includes('import')
					? rewriteWorkerClassicDynamicImports(
							source,
							`globalThis.__stompDynImport__(${JSON.stringify(this.scriptURL)})`,
						)
					: source;
				realm.evaluate(`${rewrittenSource}\n;undefined;`);
				this.#flushPending();
			})
			.catch((err) => {
				this.#emitError(err);
			});
	}
}

export interface VirtualSharedWorkerExecutorContext {
	readonly scriptURL: string;
	readonly origin: string;
	readonly name: string;
	onConnect(handler: (port: VirtualMessagePort) => void): void;
}

export type VirtualSharedWorkerExecutor = (
	context: VirtualSharedWorkerExecutorContext,
) =>
	| VirtualWorkerExecutorHandle
	| void
	| Promise<VirtualWorkerExecutorHandle | void>;

interface SharedWorkerInstance {
	readonly key: string;
	readonly realm: StompRealm | null;
	readonly handle: VirtualWorkerExecutorHandle | null;
	connectHandlers: Array<(port: VirtualMessagePort) => void>;
	pendingPorts: VirtualMessagePort[];
	ready: boolean;
	terminated: boolean;
	terminate(): void;
}

/** Origin-partitioned registry for VirtualSharedWorker instances. */
export class SharedWorkerRegistry {
	readonly #instances = new Map<string, SharedWorkerInstance>();

	getKey(origin: string, scriptURL: string, name: string): string {
		return `${normalizeOrigin(origin)}\0${scriptURL}\0${name}`;
	}

	get(key: string): SharedWorkerInstance | undefined {
		return this.#instances.get(key);
	}

	set(key: string, instance: SharedWorkerInstance): void {
		this.#instances.set(key, instance);
	}

	delete(key: string): boolean {
		return this.#instances.delete(key);
	}

	terminateAll(): void {
		for (const inst of this.#instances.values()) {
			try {
				inst.terminate();
			} catch {
				// Ignore worker termination errors during teardown.
			}
		}
		this.#instances.clear();
	}
}

export interface VirtualSharedWorkerOptions {
	name?: string;
	type?: 'classic' | 'module';
	origin?: string;
	registry?: SharedWorkerRegistry;
	scriptSource?: string;
	scriptLoader?: (url: string) => string | Promise<string>;
	resolveBlobUrl?: (url: string) => Blob | undefined;
	navigatorSnapshot?: Record<string, unknown>;
	fetchFn?: typeof fetch;
	executor?: VirtualSharedWorkerExecutor;
	realmOptions?: Omit<StompRealmOptions, 'origin' | 'url'>;
}

const SHARED_WORKER_REALM_BOOTSTRAP = `
(function initSharedWorkerRealm(
	onPortPost,
	onPortClose,
	onError,
	workerName,
	workerOrigin,
	workerScriptUrl,
	navigatorJson,
	hostSetTimeout,
	hostClearTimeout,
	hostSetInterval,
	hostClearInterval,
	hostPerfNow,
	hostGetRandomHex,
	hostAtob,
	hostBtoa
) {
	const msgCodec = ${STRUCTURED_MSG_CODEC_SOURCE};
	const scopeListeners = new Map();
	self.name = workerName;
	self.origin = workerOrigin;
	self.isSecureContext =
		typeof workerOrigin === 'string' &&
		(workerOrigin.startsWith('https://') ||
			workerOrigin.startsWith('http://localhost') ||
			workerOrigin.startsWith('http://127.0.0.1'));
	self.onconnect = null;
	self.onerror = null;
	self.addEventListener = function addEventListener(type, fn) {
		if (typeof fn !== 'function') return;
		const list = scopeListeners.get(type) || [];
		if (!list.includes(fn)) list.push(fn);
		scopeListeners.set(type, list);
	};
	self.removeEventListener = function removeEventListener(type, fn) {
		const list = scopeListeners.get(type);
		if (!list) return;
		const idx = list.indexOf(fn);
		if (idx !== -1) list.splice(idx, 1);
	};
	function WorkerGlobalScope() {}
	function SharedWorkerGlobalScope() {}
	SharedWorkerGlobalScope.prototype = Object.create(WorkerGlobalScope.prototype);
	SharedWorkerGlobalScope.prototype.constructor = SharedWorkerGlobalScope;
	self.WorkerGlobalScope = WorkerGlobalScope;
	self.SharedWorkerGlobalScope = SharedWorkerGlobalScope;
	function WorkerNavigator() {}
	const navData = (() => {
		try {
			return JSON.parse(navigatorJson || '{}') || {};
		} catch {
			return {};
		}
	})();
	const workerNav = Object.create(WorkerNavigator.prototype);
	const navDefaults = {
		userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
		appVersion: '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
		appName: 'Netscape',
		appCodeName: 'Mozilla',
		platform: 'Win32',
		product: 'Gecko',
		productSub: '20030107',
		vendor: 'Google Inc.',
		language: 'en-US',
		languages: ['en-US', 'en'],
		hardwareConcurrency: 8,
		deviceMemory: 8,
		maxTouchPoints: 0,
		onLine: true,
		webdriver: false,
	};
	const mergedNav = navData ? { ...navDefaults, ...navData } : navDefaults;
	if (Array.isArray(mergedNav.languages)) {
		mergedNav.languages = Object.freeze(mergedNav.languages.slice());
	}
	for (const k in mergedNav) {
		if (!Object.prototype.hasOwnProperty.call(mergedNav, k)) continue;
		const v = mergedNav[k];
		Object.defineProperty(WorkerNavigator.prototype, k, {
			get() { return v; },
			enumerable: true,
			configurable: true,
		});
	}
	self.WorkerNavigator = WorkerNavigator;
	self.navigator = workerNav;
	function WorkerLocation() {}
	const locObj = Object.create(WorkerLocation.prototype);
	const parsedHref = String(workerScriptUrl || workerOrigin || 'about:blank');
	let proto = 'https:', host = '', hostname = '', portNum = '', pathname = '/', search = '', hash = '';
	try {
		const m = /^([a-z][a-z0-9+.-]*:)(?:\\/\\/([^\\/?#]*))?([^?#]*)(\\?[^#]*)?(#.*)?$/i.exec(parsedHref);
		if (m) {
			proto = m[1] || proto;
			host = m[2] || '';
			const colon = host.lastIndexOf(':');
			if (colon !== -1 && !host.endsWith(']')) {
				hostname = host.slice(0, colon);
				portNum = host.slice(colon + 1);
			} else {
				hostname = host;
			}
			pathname = m[3] || '/';
			search = m[4] || '';
			hash = m[5] || '';
		}
	} catch {
		/* Keep default location fields if URL regex parsing fails. */
	}
	Object.defineProperties(locObj, {
		href: { value: parsedHref, enumerable: true },
		origin: { value: workerOrigin, enumerable: true },
		protocol: { value: proto, enumerable: true },
		host: { value: host, enumerable: true },
		hostname: { value: hostname, enumerable: true },
		port: { value: portNum, enumerable: true },
		pathname: { value: pathname, enumerable: true },
		search: { value: search, enumerable: true },
		hash: { value: hash, enumerable: true },
		toString: { value: function toString() { return parsedHref; } },
	});
	self.WorkerLocation = WorkerLocation;
	self.location = locObj;
	self.performance = {
		timeOrigin: Date.now() - hostPerfNow(),
		now: function now() { return hostPerfNow(); },
	};
	self.setTimeout = function setTimeout(fn, ms) {
		let cb;
		if (typeof fn === 'function') {
			const argc = arguments.length;
			if (argc <= 2) {
				cb = () => fn.call(self);
			} else {
				const args = new Array(argc - 2);
				for (let i = 2; i < argc; i++) args[i - 2] = arguments[i];
				cb = () => fn.apply(self, args);
			}
		} else {
			cb = () => (0, eval)(String(fn));
		}
		return hostSetTimeout(cb, Number(ms) || 0);
	};
	self.clearTimeout = function clearTimeout(id) { hostClearTimeout(Number(id) || 0); };
	self.setInterval = function setInterval(fn, ms) {
		let cb;
		if (typeof fn === 'function') {
			const argc = arguments.length;
			if (argc <= 2) {
				cb = () => fn.call(self);
			} else {
				const args = new Array(argc - 2);
				for (let i = 2; i < argc; i++) args[i - 2] = arguments[i];
				cb = () => fn.apply(self, args);
			}
		} else {
			cb = () => (0, eval)(String(fn));
		}
		return hostSetInterval(cb, Number(ms) || 0);
	};
	self.clearInterval = function clearInterval(id) { hostClearInterval(Number(id) || 0); };
	self.atob = function atob(s) { return hostAtob(String(s)); };
	self.btoa = function btoa(s) { return hostBtoa(String(s)); };
	if (typeof self.MessagePort !== 'function' || typeof self.MessageChannel !== 'function') {
		const portStates = new WeakMap();
		function flushPortQueue(port) {
			const state = portStates.get(port);
			if (!state || state.closed || !state.started || state.flushing) return;
			state.flushing = true;
			const pump = () => {
				if (state.closed || !state.started) {
					state.flushing = false;
					return;
				}
				const head = state.queueHead || 0;
				if (head >= state.queue.length) {
					state.queue.length = 0;
					state.queueHead = 0;
					state.flushing = false;
					return;
				}
				const next = state.queue[head];
				const nextHead = head + 1;
				if (nextHead >= state.queue.length) {
					state.queue.length = 0;
					state.queueHead = 0;
				} else if (nextHead >= 64 && nextHead * 2 >= state.queue.length) {
					state.queue.splice(0, nextHead);
					state.queueHead = 0;
				} else {
					state.queueHead = nextHead;
				}
				if (!next) {
					state.flushing = false;
					return;
				}
				const ev = {
					type: 'message',
					data: next.data,
					isTrusted: true,
					origin: '',
					source: null,
					lastEventId: '',
					ports: next.ports,
					target: port,
					currentTarget: port,
				};
				if (typeof state.onmessage === 'function') {
					try {
						state.onmessage.call(port, ev);
					} catch (err) {
						onError(err instanceof Error ? err.message : String(err));
					}
				}
				const list = state.listeners.get('message');
				if (list) {
					for (const fn of list.slice()) {
						try {
							fn.call(port, ev);
						} catch (err) {
							onError(err instanceof Error ? err.message : String(err));
						}
					}
				}
				if (state.queueHead < state.queue.length) {
					queueMicrotask(pump);
				} else {
					state.queue.length = 0;
					state.queueHead = 0;
					state.flushing = false;
				}
			};
			queueMicrotask(pump);
		}
		function MessagePort() {
			throw new TypeError('Illegal constructor');
		}
		MessagePort.prototype.start = function start() {
			const state = portStates.get(this);
			if (!state || state.closed) return;
			state.started = true;
			flushPortQueue(this);
		};
		MessagePort.prototype.close = function close() {
			const state = portStates.get(this);
			if (!state) return;
			state.closed = true;
			state.queue.length = 0;
			state.queueHead = 0;
			state.peer = null;
		};
		MessagePort.prototype.postMessage = function postMessage(data, transfer) {
			const state = portStates.get(this);
			if (!state || state.closed || !state.peer) return;
			const peer = state.peer;
			const peerState = portStates.get(peer);
			if (!peerState || peerState.closed) return;
			const ports = [];
			if (transfer && typeof transfer[Symbol.iterator] === 'function') {
				for (const item of transfer) {
					if (item && portStates.has(item)) {
						ports.push(item);
					}
				}
			}
			peerState.queue.push({ data, ports });
			flushPortQueue(peer);
		};
		MessagePort.prototype.addEventListener = function addEventListener(type, fn) {
			const state = portStates.get(this);
			if (!state || typeof fn !== 'function') return;
			const list = state.listeners.get(type) || [];
			if (!list.includes(fn)) list.push(fn);
			state.listeners.set(type, list);
		};
		MessagePort.prototype.removeEventListener = function removeEventListener(type, fn) {
			const state = portStates.get(this);
			if (!state) return;
			const list = state.listeners.get(type);
			if (!list) return;
			const idx = list.indexOf(fn);
			if (idx !== -1) list.splice(idx, 1);
		};
		MessagePort.prototype.dispatchEvent = function dispatchEvent(ev) {
			const state = portStates.get(this);
			if (!state || !ev || typeof ev.type !== 'string') return false;
			const handler = state['on' + ev.type];
			if (typeof handler === 'function') handler.call(this, ev);
			const list = state.listeners.get(ev.type);
			if (list) {
				for (const fn of list.slice()) {
					fn.call(this, ev);
				}
			}
			return true;
		};
		Object.defineProperty(MessagePort.prototype, 'onmessage', {
			enumerable: true,
			configurable: true,
			get() {
				const state = portStates.get(this);
				return state ? state.onmessage : null;
			},
			set(fn) {
				const state = portStates.get(this);
				if (!state) return;
				state.onmessage = typeof fn === 'function' ? fn : null;
				if (state.onmessage) {
					state.started = true;
					flushPortQueue(this);
				}
			},
		});
		Object.defineProperty(MessagePort.prototype, 'onmessageerror', {
			enumerable: true,
			configurable: true,
			get() {
				const state = portStates.get(this);
				return state ? state.onmessageerror : null;
			},
			set(fn) {
				const state = portStates.get(this);
				if (!state) return;
				state.onmessageerror = typeof fn === 'function' ? fn : null;
			},
		});
		function makePort() {
			const p = Object.create(MessagePort.prototype);
			portStates.set(p, {
				peer: null,
				queue: [],
				started: false,
				closed: false,
				flushing: false,
				onmessage: null,
				onmessageerror: null,
				listeners: new Map(),
			});
			return p;
		}
		function MessageChannel() {
			const p1 = makePort();
			const p2 = makePort();
			portStates.get(p1).peer = p2;
			portStates.get(p2).peer = p1;
			this.port1 = p1;
			this.port2 = p2;
		}
		self.MessagePort = MessagePort;
		self.MessageChannel = MessageChannel;
	}
	self.crypto = {
		getRandomValues: function getRandomValues(arr) {
			if (!arr || typeof arr.byteLength !== 'number') {
				throw new TypeError('Expected TypedArray');
			}
			const hex = hostGetRandomHex(arr.byteLength);
			const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
			for (let i = 0; i < view.length; i++) {
				const p = i * 2;
				if (p + 1 >= hex.length) {
					view[i] = 0;
					continue;
				}
				const hi = hex.charCodeAt(p);
				const lo = hex.charCodeAt(p + 1);
				view[i] =
					(((hi <= 57 ? hi - 48 : (hi | 32) - 87) << 4) |
						(lo <= 57 ? lo - 48 : (lo | 32) - 87)) &
					255;
			}
			return arr;
		},
	};
	const ports = new Map();
	function dispatchPortEvent(entry, ev) {
		try {
			if (typeof entry.onmessage === 'function') {
				entry.onmessage(ev);
			}
			for (const fn of entry.listeners.slice()) {
				fn(ev);
			}
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		}
	}
	return {
		connect: function connect(portId) {
			const entry = {
				onmessage: null,
				listeners: [],
				started: false,
				closed: false,
				queue: [],
			};
			const port = {
				get onmessage() {
					return entry.onmessage;
				},
				set onmessage(fn) {
					entry.onmessage = typeof fn === 'function' ? fn : null;
					if (entry.onmessage) {
						port.start();
					}
				},
				postMessage(data) {
					if (entry.closed) return;
					onPortPost(portId, msgCodec.encode(data));
				},
				start() {
					if (entry.closed || entry.started) return;
					entry.started = true;
					const pending = entry.queue.splice(0);
					for (const ev of pending) {
						dispatchPortEvent(entry, ev);
					}
				},
				close() {
					if (entry.closed) return;
					entry.closed = true;
					entry.queue = [];
					entry.listeners = [];
					ports.delete(portId);
					onPortClose(portId);
				},
				addEventListener(type, fn) {
					if (type === 'message' && typeof fn === 'function' && !entry.listeners.includes(fn)) {
						entry.listeners.push(fn);
					}
				},
				removeEventListener(type, fn) {
					if (type === 'message') {
						const idx = entry.listeners.indexOf(fn);
						if (idx !== -1) entry.listeners.splice(idx, 1);
					}
				},
			};
			ports.set(portId, entry);
			const connectEv = { type: 'connect', ports: [port], source: port };
			try {
				if (typeof self.onconnect === 'function') {
					self.onconnect(connectEv);
				}
				const list = scopeListeners.get('connect');
				if (list) {
					for (const fn of list.slice()) {
						fn(connectEv);
					}
				}
			} catch (err) {
				onError(err instanceof Error ? err.message : String(err));
			}
		},
		deliver: function deliver(portId, serialized) {
			const entry = ports.get(portId);
			if (!entry || entry.closed) return;
			try {
				const data = msgCodec.decode(serialized);
				const ev = { type: 'message', data, isTrusted: true, origin: '', source: null, ports: [] };
				if (!entry.started) {
					entry.queue.push(ev);
					return;
				}
				dispatchPortEvent(entry, ev);
			} catch (err) {
				onError(err instanceof Error ? err.message : String(err));
			}
		},
	};
})
`;

export class VirtualSharedWorker extends VirtualEventTarget {
	readonly port: VirtualMessagePort;
	readonly scriptURL: string;
	readonly origin: string;
	readonly name: string;
	onerror: ((ev: VirtualErrorEvent) => void) | null = null;

	constructor(scriptURL: string | URL, options?: VirtualSharedWorkerOptions) {
		super();
		const creatorOrigin = normalizeOrigin(
			options?.origin ?? 'https://example.invalid',
		);
		this.origin = creatorOrigin;
		this.name = String(options?.name ?? '');

		const rawUrl =
			scriptURL instanceof URL ? scriptURL.href : String(scriptURL);
		const resolved = new URL(rawUrl, `${creatorOrigin}/`);
		if (
			resolved.protocol !== 'blob:' &&
			resolved.protocol !== 'data:' &&
			resolved.origin !== creatorOrigin
		) {
			throw createDOMException(
				`Failed to construct 'SharedWorker': Script at '${resolved.href}' cannot be accessed from origin '${creatorOrigin}'.`,
				'SecurityError',
			);
		}
		this.scriptURL = resolved.href;

		const { port1, port2 } = createVirtualMessageChannel();
		this.port = port1;

		const registry = options?.registry ?? new SharedWorkerRegistry();
		const key = registry.getKey(this.origin, this.scriptURL, this.name);
		let instance = registry.get(key);

		const resolveBlobUrl =
			resolved.protocol === 'blob:' ? options?.resolveBlobUrl : undefined;
		const pinnedBlob = resolveBlobUrl
			? resolveBlobUrl(this.scriptURL)
			: undefined;

		if (!instance) {
			instance = this.#createInstance(key, registry, options, pinnedBlob);
			registry.set(key, instance);
		}

		if (instance.ready) {
			queueMicrotask(() => {
				for (const fn of instance!.connectHandlers) {
					fn(port2);
				}
			});
		} else {
			instance.pendingPorts.push(port2);
		}
	}

	#createInstance(
		key: string,
		registry: SharedWorkerRegistry,
		options?: VirtualSharedWorkerOptions,
		pinnedBlob?: Blob,
	): SharedWorkerInstance {
		let realm: StompRealm | null = null;
		let handle: VirtualWorkerExecutorHandle | null = null;
		const timers = new Map<number, ReturnType<typeof setTimeout>>();
		const intervals = new Map<number, ReturnType<typeof setInterval>>();
		let nextTimerId = 1;

		const instance: SharedWorkerInstance = {
			key,
			get realm() {
				return realm;
			},
			get handle() {
				return handle;
			},
			connectHandlers: [],
			pendingPorts: [],
			ready: false,
			terminated: false,
			terminate() {
				if (this.terminated) return;
				this.terminated = true;
				this.pendingPorts = [];
				this.connectHandlers = [];
				for (const t of timers.values()) clearTimeout(t);
				timers.clear();
				for (const i of intervals.values()) clearInterval(i);
				intervals.clear();
				if (handle) {
					try {
						handle.terminate();
					} catch {
						// Ignore handle termination errors so realm cleanup still runs.
					} finally {
						handle = null;
					}
				}
				if (realm) {
					try {
						realm.dispose();
					} catch {
						// Ignore realm disposal errors during shared worker termination.
					} finally {
						realm = null;
					}
				}
			},
		};

		const markReady = () => {
			if (instance.terminated) return;
			instance.ready = true;
			const queued = instance.pendingPorts.splice(0);
			for (const p of queued) {
				for (const fn of instance.connectHandlers) {
					fn(p);
				}
			}
		};

		const failAndEvict = (err: unknown) => {
			if (registry.get(key) === instance) {
				registry.delete(key);
			}
			instance.terminate();
			this.dispatchEvent(
				new VirtualErrorEvent('error', {
					message: err instanceof Error ? err.message : String(err),
					filename: this.scriptURL,
					error: err,
				}),
			);
		};

		const executor = options?.executor;
		if (executor) {
			const ctx: VirtualSharedWorkerExecutorContext = {
				scriptURL: this.scriptURL,
				origin: this.origin,
				name: this.name,
				onConnect: (fn) => {
					instance.connectHandlers.push(fn);
				},
			};
			Promise.resolve()
				.then(() => executor(ctx))
				.then((h) => {
					handle = h ?? null;
					markReady();
				})
				.catch(failAndEvict);
			return instance;
		}

		const scriptSource = options?.scriptSource;
		const scriptLoader = options?.scriptLoader;
		const realmOptions = options?.realmOptions;
		const fetchFn = options?.fetchFn;
		const navigatorSnapshot = options?.navigatorSnapshot;
		const loadSource = async (): Promise<string> => {
			if (scriptSource !== undefined) {
				return scriptSource;
			}
			if (pinnedBlob) {
				return await pinnedBlob.text();
			}
			if (scriptLoader) {
				return await scriptLoader(this.scriptURL);
			}
			throw createDOMException(
				`No scriptSource or scriptLoader provided for shared worker ${this.scriptURL}.`,
				'NetworkError',
			);
		};

		Promise.resolve()
			.then(() => loadSource())
			.then((source) => {
				if (instance.terminated) return;
				const opts: StompRealmOptions = {
					...realmOptions,
					origin: this.origin,
					url: this.scriptURL,
				};
				if (fetchFn && !realmOptions?.network) {
					opts.network = { fetch: fetchFn };
				}
				realm = new StompRealm(opts);
				installStandardWorkerBuiltins(realm);

				// Because StompRealm enforces primitive-only return values across
				// wrapped functions, register connect/deliver bridges via two wrapped
				// functions stored on the realm global.
				let nextPortId = 1;
				const workerPorts = new Map<number, VirtualMessagePort>();

				const registerBridge = realm.evaluate(`
					(function(
						onPortPost,
						onPortClose,
						onError,
						workerName,
						workerOrigin,
						workerScriptUrl,
						navigatorJson,
						hostSetTimeout,
						hostClearTimeout,
						hostSetInterval,
						hostClearInterval,
						hostPerfNow,
						hostGetRandomHex,
						hostAtob,
						hostBtoa
					) {
						const api = (${SHARED_WORKER_REALM_BOOTSTRAP})(
							onPortPost,
							onPortClose,
							onError,
							workerName,
							workerOrigin,
							workerScriptUrl,
							navigatorJson,
							hostSetTimeout,
							hostClearTimeout,
							hostSetInterval,
							hostClearInterval,
							hostPerfNow,
							hostGetRandomHex,
							hostAtob,
							hostBtoa
						);
						globalThis.__stomp_sw_api__ = api;
					})
				`) as (
					onPortPost: (portId: number, serialized: string) => void,
					onPortClose: (portId: number) => void,
					onError: (msg: string) => void,
					workerName: string,
					workerOrigin: string,
					workerScriptUrl: string,
					navigatorJson: string,
					hostSetTimeout: (cb: () => void, ms: number) => number,
					hostClearTimeout: (id: number) => void,
					hostSetInterval: (cb: () => void, ms: number) => number,
					hostClearInterval: (id: number) => void,
					hostPerfNow: () => number,
					hostGetRandomHex: (len: number) => string,
					hostAtob: (s: string) => string,
					hostBtoa: (s: string) => string,
				) => void;

				let navJson = '{}';
				if (navigatorSnapshot) {
					try {
						navJson = JSON.stringify(navigatorSnapshot);
					} catch {
						navJson = '{}';
					}
				}
				const startedAt =
					typeof performance !== 'undefined' &&
					typeof performance.now === 'function'
						? performance.now()
						: Date.now();

				registerBridge(
					(portId: number, serialized: string) => {
						const workerPort = workerPorts.get(portId);
						if (!workerPort) return;
						let parsed: unknown;
						try {
							parsed = HOST_STRUCTURED_CODEC.decode(serialized);
						} catch {
							parsed = serialized;
						}
						try {
							workerPort.postMessage(parsed);
						} catch (err) {
							const msg = err instanceof Error ? err.message : String(err);
							this.dispatchEvent(
								new VirtualErrorEvent('error', {
									message: msg,
									filename: this.scriptURL,
									error: err instanceof Error ? err : new Error(msg),
								}),
							);
						}
					},
					(portId: number) => {
						const workerPort = workerPorts.get(portId);
						if (!workerPort) return;
						workerPorts.delete(portId);
						workerPort.onmessage = null;
						try {
							workerPort.close();
						} catch {
							// Ignore port close errors.
						}
					},
					(msg: string) => {
						this.dispatchEvent(
							new VirtualErrorEvent('error', {
								message: msg,
								filename: this.scriptURL,
								error: new Error(msg),
							}),
						);
					},
					this.name,
					this.origin,
					this.scriptURL,
					navJson,
					(cb: () => void, ms: number) => {
						if (instance.terminated) return 0;
						const id = nextTimerId++;
						const timerHandle = setTimeout(
							() => {
								timers.delete(id);
								if (instance.terminated) return;
								try {
									cb();
								} catch (err) {
									this.dispatchEvent(
										new VirtualErrorEvent('error', {
											message: err instanceof Error ? err.message : String(err),
											filename: this.scriptURL,
											error: err,
										}),
									);
								}
							},
							Number.isFinite(ms)
								? Math.max(0, Math.min(0x7fffffff, Math.trunc(ms)))
								: 0,
						);
						timers.set(id, timerHandle);
						return id;
					},
					(id: number) => {
						const timerHandle = timers.get(id);
						if (timerHandle !== undefined) {
							clearTimeout(timerHandle);
							timers.delete(id);
						}
					},
					(cb: () => void, ms: number) => {
						if (instance.terminated) return 0;
						const id = nextTimerId++;
						const intervalHandle = setInterval(
							() => {
								if (instance.terminated) return;
								try {
									cb();
								} catch (err) {
									this.dispatchEvent(
										new VirtualErrorEvent('error', {
											message: err instanceof Error ? err.message : String(err),
											filename: this.scriptURL,
											error: err,
										}),
									);
								}
							},
							Number.isFinite(ms)
								? Math.max(10, Math.min(0x7fffffff, Math.trunc(ms)))
								: 10,
						);
						intervals.set(id, intervalHandle);
						return id;
					},
					(id: number) => {
						const intervalHandle = intervals.get(id);
						if (intervalHandle !== undefined) {
							clearInterval(intervalHandle);
							intervals.delete(id);
						}
					},
					() =>
						typeof performance !== 'undefined' &&
						typeof performance.now === 'function'
							? Math.max(0, performance.now() - startedAt)
							: Math.max(0, Date.now() - startedAt),
					(len: number) => {
						const n = Math.max(0, Math.min(65536, len | 0));
						const bytes = new Uint8Array(n);
						if (
							typeof crypto !== 'undefined' &&
							typeof crypto.getRandomValues === 'function'
						) {
							crypto.getRandomValues(bytes);
						} else {
							for (let i = 0; i < n; i++) {
								bytes[i] = Math.floor(Math.random() * 256);
							}
						}
						let hex = '';
						for (let i = 0; i < n; i++) hex += IDB_HEX_LUT[bytes[i]!];
						return hex;
					},
					(s: string) => (typeof atob === 'function' ? atob(s) : ''),
					(s: string) => (typeof btoa === 'function' ? btoa(s) : ''),
				);

				const connectInRealm = realm.evaluate(
					'(portId) => globalThis.__stomp_sw_api__.connect(portId)',
				) as (portId: number) => void;

				const deliverInRealm = realm.evaluate(
					'(portId, serialized) => globalThis.__stomp_sw_api__.deliver(portId, serialized)',
				) as (portId: number, serialized: string) => void;

				realm.evaluate(`${source}\n;undefined;`);

				instance.connectHandlers.push((workerPort: VirtualMessagePort) => {
					const portId = nextPortId++;
					workerPorts.set(portId, workerPort);
					connectInRealm(portId);
					if (workerPorts.has(portId)) {
						workerPort.onmessage = (ev: VirtualMessageEvent) => {
							if (instance.terminated || !workerPorts.has(portId)) return;
							deliverInRealm(portId, HOST_STRUCTURED_CODEC.encode(ev.data));
						};
					}
				});

				markReady();
			})
			.catch(failAndEvict);

		return instance;
	}
}

// ---------------------------------------------------------------------------
// Convenience origin-scoped bundle factory
// ---------------------------------------------------------------------------

export interface OriginWebPlatformOptions {
	url: string;
	idbRegistry?: IDBOriginRegistry;
	cacheRegistry?: CacheOriginRegistry;
	lockRegistry?: LockOriginRegistry;
	sharedWorkerRegistry?: SharedWorkerRegistry;
	cookieJar?: VirtualCookieJar;
	fetch?: VirtualCacheFetch;
	initialPermissions?: Record<string, VirtualPermissionState>;
}

export function createOriginWebPlatformAPIs(options: OriginWebPlatformOptions) {
	const parsed = new URL(options.url);
	const origin = parsed.origin;
	return {
		origin,
		indexedDB: new VirtualIDBFactory(origin, options.idbRegistry),
		caches: new VirtualCacheStorage(origin, {
			registry: options.cacheRegistry,
			fetch: options.fetch,
		}),
		cookieStore: new VirtualCookieStore(parsed.href, options.cookieJar),
		permissions: new VirtualPermissions(origin, {
			initialStates: options.initialPermissions,
		}),
		locks: new VirtualLockManager(origin, { registry: options.lockRegistry }),
		navigation: new VirtualNavigation(parsed.href),
		createWorker: (
			scriptURL: string | URL,
			workerOpts?: Omit<VirtualWorkerOptions, 'origin'>,
		) => new VirtualWorker(scriptURL, { ...workerOpts, origin }),
		createSharedWorker: (
			scriptURL: string | URL,
			workerOpts?: Omit<VirtualSharedWorkerOptions, 'origin' | 'registry'>,
		) =>
			new VirtualSharedWorker(scriptURL, {
				...workerOpts,
				origin,
				registry: options.sharedWorkerRegistry,
			}),
	};
}

const INDEXED_DB_AND_WORKERS_TAGS: [object, string][] = [
	[VirtualEvent.prototype, 'Event'],
	[VirtualEventTarget.prototype, 'EventTarget'],
	[VirtualDOMStringList.prototype, 'DOMStringList'],
	[VirtualIDBKeyRange.prototype, 'IDBKeyRange'],
	[VirtualIDBVersionChangeEvent.prototype, 'IDBVersionChangeEvent'],
	[VirtualIDBRequest.prototype, 'IDBRequest'],
	[VirtualIDBOpenDBRequest.prototype, 'IDBOpenDBRequest'],
	[VirtualIDBCursor.prototype, 'IDBCursor'],
	[VirtualIDBCursorWithValue.prototype, 'IDBCursorWithValue'],
	[VirtualIDBIndex.prototype, 'IDBIndex'],
	[VirtualIDBObjectStore.prototype, 'IDBObjectStore'],
	[VirtualIDBTransaction.prototype, 'IDBTransaction'],
	[VirtualIDBDatabase.prototype, 'IDBDatabase'],
	[VirtualIDBFactory.prototype, 'IDBFactory'],
	[VirtualCache.prototype, 'Cache'],
	[VirtualCacheStorage.prototype, 'CacheStorage'],
	[VirtualCookieChangeEvent.prototype, 'CookieChangeEvent'],
	[VirtualCookieStore.prototype, 'CookieStore'],
	[VirtualPermissionStatus.prototype, 'PermissionStatus'],
	[VirtualPermissions.prototype, 'Permissions'],
	[VirtualLock.prototype, 'Lock'],
	[VirtualLockManager.prototype, 'LockManager'],
	[VirtualNavigationHistoryEntry.prototype, 'NavigationHistoryEntry'],
	[
		VirtualNavigationCurrentEntryChangeEvent.prototype,
		'NavigationCurrentEntryChangeEvent',
	],
	[VirtualNavigateEvent.prototype, 'NavigateEvent'],
	[VirtualNavigation.prototype, 'Navigation'],
	[VirtualMessageEvent.prototype, 'MessageEvent'],
	[VirtualErrorEvent.prototype, 'ErrorEvent'],
	[VirtualMessagePort.prototype, 'MessagePort'],
	[VirtualWorker.prototype, 'Worker'],
	[VirtualSharedWorker.prototype, 'SharedWorker'],
];
for (const [proto, tag] of INDEXED_DB_AND_WORKERS_TAGS) {
	Object.defineProperty(proto, Symbol.toStringTag, {
		value: tag,
		configurable: true,
	});
}
