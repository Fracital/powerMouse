// TC39 ShadowRealm-compliant execution primitive (StompRealm) with isolated
// realm backends (node:vm in Node, hidden iframe in browser main thread,
// Proxy compartment in Workers), content-hash compilation caching, virtualized
// environment hooks, and zero side effects on module import.

import {
	lowerCompartmentScript,
	rewriteTypeofDocumentAll,
} from './compartmentLowerer';
import {
	RealmEnvironment,
	type RealmEnvironmentOptions,
	type RealmEnvironmentStats,
} from './environment';
import {
	CallableMembrane,
	createHostMembraneAdapter,
	type BoundaryValue,
	type MembraneDebugHook,
	type MembraneRealmAdapter,
	type WrappedFunction,
} from './membrane';

export type IsolationMode = 'auto' | 'vm' | 'iframe' | 'compartment';
export type ConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

// Snapshot shared intrinsics before guest scripts run so CompartmentBackend.dispose()
// can restore them across navigations inside the same worker.
const ORIGINAL_FUNCTION_TO_STRING = Function.prototype.toString;
const ORIGINAL_JSON_PARSE = JSON.parse;
const ORIGINAL_JSON_STRINGIFY = JSON.stringify;
const ORIGINAL_MAP_HAS = Map.prototype.has;
const ORIGINAL_ARRAY_PUSH = Array.prototype.push;
const ORIGINAL_PROMISE_THEN = Promise.prototype.then;

export interface StompRewriterContext {
	readonly type: 'script' | 'module';
	readonly specifier?: string;
}

export interface StompRewriterOutput {
	readonly code: string;
	/** True when the rewriter already lowered free globals to `__vdom_env__.<name>`, skipping `with(Proxy) + eval`. */
	readonly prelowered?: boolean;
	/** True when the rewriter already lowered ESM `export`/`import` syntax into `__stomp_exports__`. */
	readonly moduleLowered?: boolean;
}

export type StompRewriterResult = string | StompRewriterOutput;

export type StompRewriter = (
	sourceText: string,
	context: StompRewriterContext,
) => StompRewriterResult;

export function normalizeRewriterResult(
	result: StompRewriterResult,
): StompRewriterOutput {
	if (typeof result === 'string') {
		return { code: result };
	}
	return result;
}

export type StompModuleLoader = (
	specifier: string,
	origin: string,
) =>
	Promise<string | Record<string, unknown>> | string | Record<string, unknown>;

export interface StompRealmOptions extends RealmEnvironmentOptions {
	/** Optional realm identifier used in diagnostics and CDP introspection. */
	id?: string;
	/** Optional callback invoked whenever guest `localStorage` mutates (`setItem`, `removeItem`, `clear`, or named property writes). */
	onLocalStorageChange?: LocalStorageChangeHook;
	/** Optional JS/module rewriter hook (e.g. Estrogen or rust/rwjs). */
	rewriter?: StompRewriter;
	/** Optional module loader for `importValue`. Falls back to virtual `fetch`. */
	moduleLoader?: StompModuleLoader;
	/** Optional debug hook notified before cross-realm errors become host TypeError. */
	debugHook?: MembraneDebugHook;
	/** Optional console observer for CDP `Runtime.consoleAPICalled`. */
	consoleHook?: (level: ConsoleLevel, args: unknown[]) => void;
	/** Isolation backend selection. Defaults to `'auto'`. */
	isolationMode?: IsolationMode;
	/** Freeze realm intrinsics (`Object.prototype`, `Array.prototype`, etc.) on creation. */
	freezeIntrinsics?: boolean;
	/** Expose virtualized environment globals (`fetch`, `location`, timers, storage) inside the realm. Defaults to true. */
	exposeEnvironment?: boolean;
	/** Maximum compiled entries kept in the content-hash cache. Defaults to 256. */
	maxCacheEntries?: number;
	/** Allow classic compartment scripts and Function() bodies to run sloppy unless they opt into 'use strict'. Defaults to false. */
	allowSloppyScripts?: boolean;
	/** Enable static lexical pre-lowering in compartment mode to avoid `with(Proxy)` deopts. Defaults to true. */
	prelowerCompartment?: boolean;
	/** Optional per-evaluation V8 timeout (ms) in Node `vm` mode (e.g. bounded server-side SSR). */
	evalTimeoutMs?: number;
}

export interface StompRealmStats {
	readonly id: string;
	readonly disposed: boolean;
	readonly isolationMode: Exclude<IsolationMode, 'auto'>;
	readonly origin: string;
	readonly evaluations: number;
	readonly imports: number;
	readonly cacheHits: number;
	readonly cacheMisses: number;
	readonly cacheSize: number;
	readonly l1CacheSize: number;
	readonly environment: RealmEnvironmentStats;
}

/** Minimal typing for Node's built-in `node:vm` module accessed dynamically. */
export interface NodeVMLike {
	createContext(
		sandbox?: Record<string, unknown>,
		options?: Record<string, unknown>,
	): Record<string, unknown>;
	isContext(obj: unknown): boolean;
	Script: new (
		code: string,
		options?: { filename?: string; cachedData?: Uint8Array | ArrayBuffer },
	) => {
		runInContext(
			context: Record<string, unknown>,
			options?: { timeout?: number },
		): unknown;
		runInThisContext(options?: { timeout?: number }): unknown;
		createCachedData?: () => Uint8Array;
	};
}

/** Synchronously loads `node:vm` in Node >=22 without static imports or side effects. */
export function tryGetNodeVM(): NodeVMLike | null {
	try {
		const proc = (
			globalThis as {
				process?: { getBuiltinModule?: (id: string) => unknown };
			}
		).process;
		if (proc && typeof proc.getBuiltinModule === 'function') {
			const mod = proc.getBuiltinModule('node:vm') as NodeVMLike | undefined;
			if (mod && typeof mod.createContext === 'function') {
				return mod;
			}
		}
	} catch {
		// Not running in Node or node:vm unavailable.
	}
	return null;
}

/** Fast deterministic 64-bit FNV-1a hex content hash (zero crypto/WASM overhead). */
const HEX2: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX2[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

function quoteJsonStr(s: string): string {
	for (let i = 0; i < s.length; i++) {
		const ch = s.charCodeAt(i);
		if (ch === 34 || ch === 92 || ch < 32 || (ch >= 0xd800 && ch <= 0xdfff)) {
			return JSON.stringify(s);
		}
	}
	return `"${s}"`;
}

function hex32Pair(h1: number, h2: number): string {
	const a = h1 >>> 0;
	const b = h2 >>> 0;
	return (
		HEX2[(a >>> 24) & 0xff] +
		HEX2[(a >>> 16) & 0xff] +
		HEX2[(a >>> 8) & 0xff] +
		HEX2[a & 0xff] +
		HEX2[(b >>> 24) & 0xff] +
		HEX2[(b >>> 16) & 0xff] +
		HEX2[(b >>> 8) & 0xff] +
		HEX2[b & 0xff]
	);
}

export function hashContent(input: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x050c5d1f;
	for (let i = 0; i < input.length; i++) {
		const ch = input.charCodeAt(i);
		h1 ^= ch & 0xff;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= (ch >>> 8) ^ (i & 0xff);
		h2 = Math.imul(h2, 0x01000193);
	}
	return hex32Pair(h1, h2);
}

const FAST_HASH_THRESHOLD = 512 * 1024;
const FAST_HASH_WINDOWS = 64;
const FAST_HASH_WINDOW_LEN = 128;

/**
 * O(1)-bounded content hash for internal cache keys where collisions are
 * verified via exact string equality (`cached.sourceText === sourceText`).
 * Avoids scanning multi-megabyte bundles character-by-character on every call.
 */
function hashContentFast(input: string): string {
	const len = input.length;
	let h1 = 0x811c9dc5 ^ len;
	let h2 = 0x050c5d1f ^ (len >>> 16);
	if (len <= FAST_HASH_THRESHOLD) {
		let i = 0;
		for (; i + 3 < len; i += 4) {
			const c0 = input.charCodeAt(i);
			const c1 = input.charCodeAt(i + 1);
			const c2 = input.charCodeAt(i + 2);
			const c3 = input.charCodeAt(i + 3);
			h1 = Math.imul(h1 ^ (c0 | (c1 << 16)), 0x01000193);
			h2 = Math.imul(h2 ^ (c2 | (c3 << 16)), 0x85ebca6b);
		}
		for (; i < len; i++) {
			const ch = input.charCodeAt(i);
			h1 = Math.imul(h1 ^ ch, 0x01000193);
			h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
		}
		return hex32Pair(h1, h2);
	}
	const maxStart = len - FAST_HASH_WINDOW_LEN;
	const step = Math.max(1, Math.floor(maxStart / (FAST_HASH_WINDOWS - 1)));
	for (let w = 0; w < FAST_HASH_WINDOWS; w++) {
		const start = w === FAST_HASH_WINDOWS - 1 ? maxStart : w * step;
		const end = start + FAST_HASH_WINDOW_LEN;
		for (let i = start; i < end; i++) {
			const ch = input.charCodeAt(i);
			h1 ^= ch & 0xff;
			h1 = Math.imul(h1, 0x01000193);
			h2 ^= (ch >>> 8) ^ (i & 0xff);
			h2 = Math.imul(h2, 0x01000193);
		}
	}
	return hex32Pair(h1, h2);
}

/**
 * Zero-allocation O(1)-bounded hash over `a + '\0' + b` for cache keys
 * where collisions are checked via exact string equality on both parts.
 */
function hashContentPairFast(a: string, b: string): string {
	const aLen = a.length;
	const bLen = b.length;
	const len = aLen + 1 + bLen;
	let h1 = 0x811c9dc5;
	let h2 = 0x050c5d1f;
	if (len <= FAST_HASH_THRESHOLD) {
		for (let i = 0; i < aLen; i++) {
			const ch = a.charCodeAt(i);
			h1 ^= ch & 0xff;
			h1 = Math.imul(h1, 0x01000193);
			h2 ^= (ch >>> 8) ^ (i & 0xff);
			h2 = Math.imul(h2, 0x01000193);
		}
		h1 = Math.imul(h1 ^ 0, 0x01000193);
		h2 = Math.imul(h2 ^ (aLen & 0xff), 0x01000193);
		const bOff = aLen + 1;
		for (let i = 0; i < bLen; i++) {
			const ch = b.charCodeAt(i);
			h1 ^= ch & 0xff;
			h1 = Math.imul(h1, 0x01000193);
			h2 ^= (ch >>> 8) ^ ((bOff + i) & 0xff);
			h2 = Math.imul(h2, 0x01000193);
		}
	} else {
		h1 ^= len;
		h2 ^= len >>> 16;
		const maxStart = len - FAST_HASH_WINDOW_LEN;
		const step = Math.max(1, Math.floor(maxStart / (FAST_HASH_WINDOWS - 1)));
		for (let w = 0; w < FAST_HASH_WINDOWS; w++) {
			const start = w === FAST_HASH_WINDOWS - 1 ? maxStart : w * step;
			const end = start + FAST_HASH_WINDOW_LEN;
			for (let i = start; i < end; i++) {
				const ch =
					i < aLen
						? a.charCodeAt(i)
						: i === aLen
							? 0
							: b.charCodeAt(i - aLen - 1);
				h1 ^= ch & 0xff;
				h1 = Math.imul(h1, 0x01000193);
				h2 ^= (ch >>> 8) ^ (i & 0xff);
				h2 = Math.imul(h2, 0x01000193);
			}
		}
	}
	return hex32Pair(h1, h2);
}

export type StorageEventDispatcher = (
	key: string | null,
	oldValue: string | null,
	newValue: string | null,
	url: string,
) => void;

export type LocalStorageChangeHook = (
	key: string | null,
	oldValue: string | null,
	newValue: string | null,
	url: string,
) => void;

/** Internal execution backend shared by StompRealm and StompVM. */
export interface RealmBackend {
	readonly mode: Exclude<IsolationMode, 'auto'>;
	readonly globalObject: Record<string, unknown>;
	readonly TypeErrorCtor: ErrorConstructor;
	readonly SyntaxErrorCtor: ErrorConstructor;
	compileRaw?(code: string, filename?: string, prelowered?: boolean): unknown;
	runCompiled?(compiled: unknown): unknown;
	evalRaw(code: string, filename?: string, prelowered?: boolean): unknown;
	createWrappedFunction(
		invoke: (args: unknown[]) => unknown,
		name: string,
		length: number,
	): WrappedFunction;
	installEnvironment(
		env: RealmEnvironment,
		consoleHook?: (level: ConsoleLevel, args: unknown[]) => void,
		onLocalStorageChange?: LocalStorageChangeHook,
	): StorageEventDispatcher | void;
	freezeIntrinsics(): void;
	dispose(): void;
}

const REALM_WRAPPER_FACTORY_SOURCE = `(function() {
	'use strict';
	const defineProperty = Object.defineProperty;
	return function(invoke, name, length) {
		const wrapped = (...args) => invoke(args);
		try {
			defineProperty(wrapped, 'name', { value: name, configurable: true });
			defineProperty(wrapped, 'length', { value: length, configurable: true });
		} catch {}
		return wrapped;
	};
})()`;

const REALM_ENV_INSTALLER_SOURCE = `(function(bridge) {
	'use strict';
	const g = globalThis;
	const defineProperty = Object.defineProperty;
	const RealmPromise = Promise;
	const RealmTypeError = TypeError;
	const RealmUint8Array = Uint8Array;
	const StringCtor = String;
	const NumberCtor = Number;

	const safeCall = (fn, ...args) => {
		try {
			return fn(...args);
		} catch (err) {
			const msg = err && typeof err.message === 'string' ? err.message : 'Host error';
			throw new RealmTypeError(msg);
		}
	};

	const makeStorage = (kind) => {
		const methods = {
			get length() { return safeCall(bridge.storageLength, kind); },
			key(index) { return safeCall(bridge.storageKey, kind, NumberCtor(index)); },
			getItem(k) { return safeCall(bridge.storageGet, kind, StringCtor(k)); },
			setItem(k, v) { safeCall(bridge.storageSet, kind, StringCtor(k), StringCtor(v)); },
			removeItem(k) { safeCall(bridge.storageRemove, kind, StringCtor(k)); },
			clear() { safeCall(bridge.storageClear, kind); },
		};
		if (typeof Proxy !== 'function') return methods;
		return new Proxy(methods, {
			get(target, prop, receiver) {
				if (typeof prop === 'symbol' || prop in target) {
					return Reflect.get(target, prop, receiver);
				}
				const val = safeCall(bridge.storageGet, kind, StringCtor(prop));
				return val === null ? undefined : val;
			},
			set(target, prop, value, receiver) {
				if (typeof prop === 'symbol' || prop in target) {
					return Reflect.set(target, prop, value, receiver);
				}
				safeCall(bridge.storageSet, kind, StringCtor(prop), StringCtor(value));
				return true;
			},
			has(target, prop) {
				if (typeof prop === 'symbol' || prop in target) return prop in target;
				return safeCall(bridge.storageGet, kind, StringCtor(prop)) !== null;
			},
			deleteProperty(target, prop) {
				if (typeof prop === 'symbol' || prop in target) return true;
				safeCall(bridge.storageRemove, kind, StringCtor(prop));
				return true;
			},
			ownKeys() {
				const len = safeCall(bridge.storageLength, kind);
				const keys = [];
				for (let i = 0; i < len; i++) {
					const k = safeCall(bridge.storageKey, kind, i);
					if (typeof k === 'string' && !(k in methods)) keys.push(k);
				}
				return keys;
			},
			getOwnPropertyDescriptor(target, prop) {
				if (typeof prop === 'symbol' || prop in target) {
					return Reflect.getOwnPropertyDescriptor(target, prop);
				}
				const val = safeCall(bridge.storageGet, kind, StringCtor(prop));
				if (val === null) return undefined;
				return {
					value: val,
					writable: true,
					enumerable: true,
					configurable: true,
				};
			},
		});
	};

	const locationObj = {
		get href() { return safeCall(bridge.locGet, 'href'); },
		set href(v) { safeCall(bridge.locAssign, StringCtor(v)); },
		get origin() { return safeCall(bridge.locGet, 'origin'); },
		get protocol() { return safeCall(bridge.locGet, 'protocol'); },
		set protocol(v) { safeCall(bridge.locSet, 'protocol', StringCtor(v)); },
		get host() { return safeCall(bridge.locGet, 'host'); },
		set host(v) { safeCall(bridge.locSet, 'host', StringCtor(v)); },
		get hostname() { return safeCall(bridge.locGet, 'hostname'); },
		set hostname(v) { safeCall(bridge.locSet, 'hostname', StringCtor(v)); },
		get port() { return safeCall(bridge.locGet, 'port'); },
		set port(v) { safeCall(bridge.locSet, 'port', StringCtor(v)); },
		get pathname() { return safeCall(bridge.locGet, 'pathname'); },
		set pathname(v) { safeCall(bridge.locSet, 'pathname', StringCtor(v)); },
		get search() { return safeCall(bridge.locGet, 'search'); },
		set search(v) { safeCall(bridge.locSet, 'search', StringCtor(v)); },
		get hash() { return safeCall(bridge.locGet, 'hash'); },
		set hash(v) { safeCall(bridge.locSet, 'hash', StringCtor(v)); },
		assign(url) { safeCall(bridge.locAssign, StringCtor(url)); },
		replace(url) { safeCall(bridge.locReplace, StringCtor(url)); },
		reload() { safeCall(bridge.locReload); },
		toString() { return safeCall(bridge.locGet, 'href'); },
	};

	const documentObj = {
		get cookie() { return safeCall(bridge.getCookie); },
		set cookie(v) { safeCall(bridge.setCookie, StringCtor(v)); },
		get location() { return locationObj; },
		set location(v) { safeCall(bridge.locAssign, StringCtor(v)); },
	};

	const consoleCounts = Object.create(null);
	const consoleTimers = Object.create(null);
	const DateNow = Date.now;
	const consoleObj = {
		log(...args) { safeCall(bridge.consoleCall, 'log', args); },
		info(...args) { safeCall(bridge.consoleCall, 'info', args); },
		warn(...args) { safeCall(bridge.consoleCall, 'warn', args); },
		error(...args) { safeCall(bridge.consoleCall, 'error', args); },
		debug(...args) { safeCall(bridge.consoleCall, 'debug', args); },
		assert(condition = false, ...data) {
			if (condition) return;
			if (data.length === 0) {
				safeCall(bridge.consoleCall, 'error', ['Assertion failed']);
			} else if (typeof data[0] === 'string') {
				data[0] = 'Assertion failed: ' + data[0];
				safeCall(bridge.consoleCall, 'error', data);
			} else {
				safeCall(bridge.consoleCall, 'error', ['Assertion failed:', ...data]);
			}
		},
		trace(...args) { safeCall(bridge.consoleCall, 'debug', args); },
		dir(...args) { safeCall(bridge.consoleCall, 'log', args); },
		dirxml(...args) { safeCall(bridge.consoleCall, 'log', args); },
		table(...args) { safeCall(bridge.consoleCall, 'log', args); },
		group(...args) { safeCall(bridge.consoleCall, 'log', args); },
		groupCollapsed(...args) { safeCall(bridge.consoleCall, 'log', args); },
		groupEnd() {},
		clear() {},
		count(label = 'default') {
			const k = StringCtor(label);
			const next = (consoleCounts[k] || 0) + 1;
			consoleCounts[k] = next;
			safeCall(bridge.consoleCall, 'log', [k + ': ' + next]);
		},
		countReset(label = 'default') {
			const k = StringCtor(label);
			if (k in consoleCounts) {
				consoleCounts[k] = 0;
			} else {
				safeCall(bridge.consoleCall, 'warn', ['Count for ' + k + ' does not exist']);
			}
		},
		time(label = 'default') {
			const k = StringCtor(label);
			if (!(k in consoleTimers)) {
				consoleTimers[k] = DateNow();
			}
		},
		timeLog(label = 'default', ...data) {
			const k = StringCtor(label);
			if (k in consoleTimers) {
				safeCall(bridge.consoleCall, 'log', [k + ': ' + (DateNow() - consoleTimers[k]) + 'ms', ...data]);
			} else {
				safeCall(bridge.consoleCall, 'warn', ['Timer ' + k + ' does not exist']);
			}
		},
		timeEnd(label = 'default') {
			const k = StringCtor(label);
			if (k in consoleTimers) {
				const elapsed = DateNow() - consoleTimers[k];
				delete consoleTimers[k];
				safeCall(bridge.consoleCall, 'log', [k + ': ' + elapsed + 'ms']);
			} else {
				safeCall(bridge.consoleCall, 'warn', ['Timer ' + k + ' does not exist']);
			}
		},
		timeStamp() {},
		profile() {},
		profileEnd() {},
	};

	const defineGlobal = (key, value) => {
		try {
			defineProperty(g, key, {
				value,
				writable: true,
				configurable: true,
				enumerable: true,
			});
		} catch {
			// Skip unforgeable host Window properties (e.g. location/document in iframe mode).
		}
	};

	const defineLazyGlobal = (key, factory) => {
		try {
			defineProperty(g, key, {
				configurable: true,
				enumerable: true,
				get() {
					const val = factory();
					try {
						defineProperty(g, key, {
							value: val,
							writable: true,
							configurable: true,
							enumerable: true,
						});
					} catch {}
					return val;
				},
				set(val) {
					try {
						defineProperty(g, key, {
							value: val,
							writable: true,
							configurable: true,
							enumerable: true,
						});
					} catch {}
				},
			});
		} catch {
			// Skip unforgeable host Window properties (e.g. location/document in iframe mode).
		}
	};

	if (!Object.getOwnPropertyDescriptor(g, 'window')) defineGlobal('window', g);
	if (!Object.getOwnPropertyDescriptor(g, 'self')) defineGlobal('self', g);
	defineLazyGlobal('location', () => locationObj);
	defineLazyGlobal('document', () => documentObj);
	defineLazyGlobal('localStorage', () => makeStorage('local'));
	defineLazyGlobal('sessionStorage', () => makeStorage('session'));
	defineLazyGlobal('console', () => consoleObj);

	// Wrap fetch in a realm-native Promise + realm-native Response facade so no
	// host Promise or host Response prototype can cross into guest code.
	defineLazyGlobal('fetch', () => (input, init) => new RealmPromise((resolve, reject) => {
		const urlStr = typeof input === 'string'
			? input
			: (input && typeof input === 'object' && typeof input.href === 'string')
				? input.href
				: (input && typeof input === 'object' && typeof input.url === 'string')
					? input.url
					: StringCtor(input);
		bridge.fetchAsync(
			urlStr,
			init,
			(ok, status, statusText, url, headersArr, readText, readBytes) => {
				const hdrMap = Object.create(null);
				for (let i = 0; i < headersArr.length; i += 2) {
					hdrMap[headersArr[i]] = headersArr[i + 1];
				}
				const headersFacade = {
					get(name) {
						if (typeof name === 'string' && name in hdrMap) {
							return hdrMap[name];
						}
						const k = StringCtor(name).toLowerCase();
						return k in hdrMap ? hdrMap[k] : null;
					},
					has(name) {
						if (typeof name === 'string' && name in hdrMap) return true;
						return StringCtor(name).toLowerCase() in hdrMap;
					},
				};
				resolve({
					ok,
					status,
					statusText,
					url,
					headers: headersFacade,
					text() {
						return new RealmPromise((res, rej) => readText(res, (m) => rej(new RealmTypeError(m))));
					},
					json() {
						return new RealmPromise((res, rej) =>
							readText((t) => {
								try { res(JSON.parse(t)); } catch (e) { rej(e); }
							}, (m) => rej(new RealmTypeError(m)))
						);
					},
					arrayBuffer() {
						return new RealmPromise((res, rej) =>
							readBytes(
								(len, getByte) => {
									const out = new RealmUint8Array(len);
									for (let i = 0; i < len; i++) out[i] = getByte(i);
									res(out.buffer);
								},
								(m) => rej(new RealmTypeError(m)),
							),
						);
					},
				});
			},
			(errMsg) => reject(new RealmTypeError(errMsg)),
		);
	}));

	const wrapTimerHandler = (fn) => {
		if (typeof fn === 'function') return fn;
		if (fn === undefined || fn === null) return () => {};
		const code = StringCtor(fn);
		return () => {
			if (typeof g.eval === 'function') {
				(0, g.eval)(code);
			}
		};
	};
	defineLazyGlobal('setTimeout', () => (fn, delay, ...args) => safeCall(bridge.setTimeout, wrapTimerHandler(fn), NumberCtor(delay || 0), typeof fn === 'function' ? args : []));
	defineLazyGlobal('clearTimeout', () => (id) => safeCall(bridge.clearTimeout, NumberCtor(id)));
	defineLazyGlobal('setInterval', () => (fn, delay, ...args) => safeCall(bridge.setInterval, wrapTimerHandler(fn), NumberCtor(delay || 0), typeof fn === 'function' ? args : []));
	defineLazyGlobal('clearInterval', () => (id) => safeCall(bridge.clearInterval, NumberCtor(id)));
	defineLazyGlobal('queueMicrotask', () => (fn) => safeCall(bridge.queueMicrotask, fn));
	defineLazyGlobal('requestAnimationFrame', () => (fn) => safeCall(bridge.requestAnimationFrame, fn));
	defineLazyGlobal('cancelAnimationFrame', () => (id) => safeCall(bridge.cancelAnimationFrame, NumberCtor(id)));
	defineLazyGlobal('WebSocket', () => function WebSocket(url, protocols) {
		const id = safeCall(bridge.createWebSocket, StringCtor(url), protocols);
		return {
			close(code, reason) { safeCall(bridge.closeConn, id, code, reason); },
		};
	});
	defineLazyGlobal('WebTransport', () => function WebTransport(url, options) {
		const id = safeCall(bridge.createWebTransport, StringCtor(url), options);
		return {
			close(info) { safeCall(bridge.closeConn, id, info); },
		};
	});
	defineLazyGlobal('EventSource', () => function EventSource(url, init) {
		const id = safeCall(bridge.createEventSource, StringCtor(url), init);
		return {
			close() { safeCall(bridge.closeConn, id); },
		};
	});

	// Minimal realm-native EventTarget on globalThis/window when the backend
	// (vm/compartment) does not already provide one, so cross-realm StorageEvent
	// listeners work out of the box and can still be overridden by installGlobals.
	let defaultListeners = null;
	let defaultDispatchEvent = null;
	if (!('addEventListener' in g) && !('dispatchEvent' in g)) {
		const RealmMap = Map;
		const RealmSet = Set;
		defaultListeners = new RealmMap();
		defineGlobal('addEventListener', function addEventListener(type, listener) {
			if (typeof listener !== 'function') return;
			const t = StringCtor(type);
			let set = defaultListeners.get(t);
			if (!set) {
				set = new RealmSet();
				defaultListeners.set(t, set);
			}
			set.add(listener);
		});
		defineGlobal('removeEventListener', function removeEventListener(type, listener) {
			const set = defaultListeners.get(StringCtor(type));
			if (set) set.delete(listener);
		});
		defaultDispatchEvent = function dispatchEvent(event) {
			if (!event || typeof event.type !== 'string') return true;
			const t = event.type;
			const set = defaultListeners.get(t);
			if (set) {
				for (const fn of set) {
					try { fn.call(g, event); } catch {}
				}
			}
			const handler = g['on' + t];
			if (typeof handler === 'function') {
				try { handler.call(g, event); } catch {}
			}
			return true;
		};
		defineGlobal('dispatchEvent', defaultDispatchEvent);
	}

	return function dispatchStorageEvent(key, oldValue, newValue, url) {
		const win = g.window || g;
		if (!win) return;
		// Fast skip when using our default EventTarget with no storage listeners.
		if (
			defaultDispatchEvent !== null &&
			win === g &&
			win.dispatchEvent === defaultDispatchEvent
		) {
			const set = defaultListeners.get('storage');
			if ((!set || set.size === 0) && typeof g.onstorage !== 'function') {
				return;
			}
		}
		let ev = null;
		if (typeof g.StorageEvent === 'function') {
			try {
				ev = new g.StorageEvent('storage', {
					key,
					oldValue,
					newValue,
					url,
					storageArea: g.localStorage,
				});
			} catch {
				ev = null;
			}
		}
		if (!ev) {
			ev = {
				type: 'storage',
				key,
				oldValue,
				newValue,
				url,
				storageArea: g.localStorage,
			};
		}
		if (typeof win.dispatchEvent === 'function') {
			try {
				win.dispatchEvent(ev);
			} catch {}
		} else if (typeof win.onstorage === 'function') {
			try {
				win.onstorage(ev);
			} catch {}
		}
	};
})`;

const FREEZE_INTRINSICS_SOURCE = `(function() {
	const targets = [
		Object, Object.prototype,
		Function, Function.prototype,
		Array, Array.prototype,
		String, String.prototype,
		Number, Number.prototype,
		Boolean, Boolean.prototype,
		Symbol, Symbol.prototype,
		Error, Error.prototype,
		TypeError, TypeError.prototype,
		Promise, Promise.prototype,
		Map, Map.prototype,
		Set, Set.prototype,
		RegExp, RegExp.prototype,
	];
	for (const t of targets) {
		try { Object.freeze(t); } catch {}
	}
})()`;

function createEnvironmentBridge(
	env: RealmEnvironment,
	consoleHook?: (level: ConsoleLevel, args: unknown[]) => void,
	onLocalStorageChange?: LocalStorageChangeHook,
): Record<string, unknown> {
	const conns = new Map<
		number,
		{ close: (code?: number, reason?: string) => void }
	>();
	let nextConnId = 1;
	const trackConn = (conn: {
		close: (code?: number, reason?: string) => void;
	}): number => {
		const id = nextConnId++;
		conns.set(id, conn);
		return id;
	};
	return {
		storageLength: (kind: 'local' | 'session') =>
			kind === 'local' ? env.localStorage.length : env.sessionStorage.length,
		storageKey: (kind: 'local' | 'session', index: number) =>
			kind === 'local'
				? env.localStorage.key(index)
				: env.sessionStorage.key(index),
		storageGet: (kind: 'local' | 'session', key: string) =>
			kind === 'local'
				? env.localStorage.getItem(key)
				: env.sessionStorage.getItem(key),
		storageSet: (kind: 'local' | 'session', key: string, value: string) => {
			if (kind === 'local') {
				const k = String(key);
				const newVal = String(value);
				const oldVal = env.localStorage.getItem(k);
				env.localStorage.setItem(k, newVal);
				if (oldVal !== newVal && onLocalStorageChange) {
					onLocalStorageChange(k, oldVal, newVal, env.location.href);
				}
			} else {
				env.sessionStorage.setItem(key, value);
			}
		},
		storageRemove: (kind: 'local' | 'session', key: string) => {
			if (kind === 'local') {
				const k = String(key);
				const oldVal = env.localStorage.getItem(k);
				env.localStorage.removeItem(k);
				if (oldVal !== null && onLocalStorageChange) {
					onLocalStorageChange(k, oldVal, null, env.location.href);
				}
			} else {
				env.sessionStorage.removeItem(key);
			}
		},
		storageClear: (kind: 'local' | 'session') => {
			if (kind === 'local') {
				const hadItems = env.localStorage.length > 0;
				env.localStorage.clear();
				if (hadItems && onLocalStorageChange) {
					onLocalStorageChange(null, null, null, env.location.href);
				}
			} else {
				env.sessionStorage.clear();
			}
		},
		locGet: (prop: keyof typeof env.location) => env.location[prop],
		locSet: (
			prop:
				| 'protocol'
				| 'host'
				| 'hostname'
				| 'port'
				| 'pathname'
				| 'search'
				| 'hash',
			val: string,
		) => {
			env.location[prop] = val;
		},
		locAssign: (url: string) => env.location.assign(url),
		locReplace: (url: string) => env.location.replace(url),
		locReload: () => env.location.reload(),
		getCookie: () => env.getDocumentCookie(),
		setCookie: (v: string) => env.setDocumentCookie(v),
		consoleCall: (level: ConsoleLevel, args: unknown[]) => {
			consoleHook?.(level, args);
		},
		fetchAsync: (
			urlStr: string,
			init: RequestInit | undefined,
			onResolve: (
				ok: boolean,
				status: number,
				statusText: string,
				url: string,
				headersArr: string[],
				readText: (
					okCb: (t: string) => void,
					errCb: (m: string) => void,
				) => void,
				readBytes: (
					okCb: (len: number, getByte: (i: number) => number) => void,
					errCb: (m: string) => void,
				) => void,
			) => void,
			onReject: (msg: string) => void,
		) => {
			env.fetch(urlStr, init).then(
				(resp) => {
					const hdrs: string[] = [];
					resp.headers.forEach((v, k) => {
						hdrs.push(k.toLowerCase(), v);
					});
					onResolve(
						resp.ok,
						resp.status,
						resp.statusText,
						resp.url,
						hdrs,
						(okCb, errCb) => {
							resp.text().then(okCb, (e) => {
								errCb(e instanceof Error ? e.message : String(e));
							});
						},
						(okCb, errCb) => {
							resp.arrayBuffer().then(
								(ab) => {
									const u8 = new Uint8Array(ab);
									okCb(u8.length, (i: number) => u8[i]);
								},
								(e) => {
									errCb(e instanceof Error ? e.message : String(e));
								},
							);
						},
					);
				},
				(err) => {
					onReject(err instanceof Error ? err.message : String(err));
				},
			);
		},
		setTimeout: (
			fn: (...args: unknown[]) => void,
			delay: number,
			args: unknown[],
		) => env.setTimeout(fn, delay, ...args),
		clearTimeout: (id: number) => env.clearTimeout(id),
		setInterval: (
			fn: (...args: unknown[]) => void,
			delay: number,
			args: unknown[],
		) => env.setInterval(fn, delay, ...args),
		clearInterval: (id: number) => env.clearInterval(id),
		queueMicrotask: (fn: () => void) => env.queueMicrotask(fn),
		requestAnimationFrame: (fn: (ts: number) => void) =>
			env.requestAnimationFrame(fn),
		cancelAnimationFrame: (id: number) => env.cancelAnimationFrame(id),
		createWebSocket: (url: string | URL, protocols?: string | string[]) =>
			trackConn(env.createWebSocket(url, protocols)),
		createWebTransport: (
			url: string | URL,
			options?: Record<string, unknown>,
		) => trackConn(env.createWebTransport(url, options)),
		createEventSource: (url: string | URL, init?: EventSourceInit) =>
			trackConn(env.createEventSource(url, init)),
		closeConn: (id: number, code?: number, reason?: string) => {
			const c = conns.get(id);
			if (!c) return;
			conns.delete(id);
			try {
				c.close(code, reason);
			} catch {
				// Ignore connection teardown errors.
			}
		},
	};
}

const ES2024_POLYFILL_SOURCE = `(() => {
	const def = (obj, key, value) => {
		if (!obj || typeof obj[key] === 'function') return;
		Object.defineProperty(obj, key, {
			value,
			writable: true,
			configurable: true,
			enumerable: false,
		});
	};
	def(Promise, 'withResolvers', function withResolvers() {
		let resolve, reject;
		const promise = new this((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	});
	def(Promise, 'try', function tryFn(callbackFn, ...args) {
		return new this((res) => {
			res(callbackFn(...args));
		});
	});
	def(Object, 'groupBy', function groupBy(items, callbackFn) {
		const out = Object.create(null);
		let i = 0;
		for (const item of items) {
			const key = callbackFn(item, i++);
			if (Object.prototype.hasOwnProperty.call(out, key)) {
				out[key].push(item);
			} else {
				out[key] = [item];
			}
		}
		return out;
	});
	def(Map, 'groupBy', function groupBy(items, callbackFn) {
		const out = new Map();
		let i = 0;
		for (const item of items) {
			const key = callbackFn(item, i++);
			const arr = out.get(key);
			if (arr) arr.push(item);
			else out.set(key, [item]);
		}
		return out;
	});
	const setProto = Set.prototype;
	const toSet = (other) => (other instanceof Set ? other : new Set(other));
	def(setProto, 'union', function union(other) {
		const out = new Set(this);
		for (const v of toSet(other)) out.add(v);
		return out;
	});
	def(setProto, 'intersection', function intersection(other) {
		const b = toSet(other);
		const out = new Set();
		for (const v of this) if (b.has(v)) out.add(v);
		return out;
	});
	def(setProto, 'difference', function difference(other) {
		const b = toSet(other);
		const out = new Set();
		for (const v of this) if (!b.has(v)) out.add(v);
		return out;
	});
	def(setProto, 'symmetricDifference', function symmetricDifference(other) {
		const out = new Set(this);
		for (const v of toSet(other)) {
			if (out.has(v)) out.delete(v);
			else out.add(v);
		}
		return out;
	});
	def(setProto, 'isSubsetOf', function isSubsetOf(other) {
		const b = toSet(other);
		if (this.size > b.size) return false;
		for (const v of this) if (!b.has(v)) return false;
		return true;
	});
	def(setProto, 'isSupersetOf', function isSupersetOf(other) {
		const b = toSet(other);
		if (this.size < b.size) return false;
		for (const v of b) if (!this.has(v)) return false;
		return true;
	});
	def(setProto, 'isDisjointFrom', function isDisjointFrom(other) {
		const b = toSet(other);
		for (const v of this) if (b.has(v)) return false;
		return true;
	});
	def(RegExp, 'escape', function escape(str) {
		if (typeof str !== 'string') {
			throw new TypeError('RegExp.escape requires a string');
		}
		let out = '';
		let from = 0;
		for (let i = 0; i < str.length; i++) {
			const c = str.charCodeAt(i);
			if (
				c === 36 ||
				c === 40 ||
				c === 41 ||
				c === 42 ||
				c === 43 ||
				c === 46 ||
				c === 63 ||
				c === 91 ||
				c === 92 ||
				c === 93 ||
				c === 94 ||
				c === 123 ||
				c === 124 ||
				c === 125
			) {
				out += str.slice(from, i) + '\\\\' + str[i];
				from = i + 1;
			}
		}
		return from === 0 ? str : out + str.slice(from);
	});
})();`;

// Lazily compiled shared vm.Script handles (zero import-time overhead) so
// creating a new StompRealm reuses pre-compiled V8 bytecode instead of
// re-parsing the wrapper/env scripts on every realm instantiation.
let sharedVmBootstrap: {
	readonly typeErrorScript: InstanceType<NodeVMLike['Script']>;
	readonly syntaxErrorScript: InstanceType<NodeVMLike['Script']>;
	readonly wrapperScript: InstanceType<NodeVMLike['Script']>;
	readonly envInstallerScript: InstanceType<NodeVMLike['Script']>;
	readonly freezeScript: InstanceType<NodeVMLike['Script']>;
	readonly es2024PolyfillScript: InstanceType<NodeVMLike['Script']>;
} | null = null;

function getSharedVmBootstrap(vm: NodeVMLike) {
	if (!sharedVmBootstrap) {
		sharedVmBootstrap = {
			typeErrorScript: new vm.Script('TypeError'),
			syntaxErrorScript: new vm.Script('SyntaxError'),
			wrapperScript: new vm.Script(REALM_WRAPPER_FACTORY_SOURCE),
			envInstallerScript: new vm.Script(REALM_ENV_INSTALLER_SOURCE),
			freezeScript: new vm.Script(FREEZE_INTRINSICS_SOURCE),
			es2024PolyfillScript: new vm.Script(ES2024_POLYFILL_SOURCE),
		};
	}
	return sharedVmBootstrap;
}

export type CompartmentStackSanitizer = (rawStack: string) => string;

const COMPARTMENT_SANITIZER_KEY = Symbol.for(
	'stomp.compartment.stackSanitizers',
);

function getCompartmentStackSanitizers(): WeakMap<
	object,
	CompartmentStackSanitizer
> {
	const host = globalThis as Record<symbol, unknown>;
	let map = host[COMPARTMENT_SANITIZER_KEY] as
		WeakMap<object, CompartmentStackSanitizer> | undefined;
	if (!map) {
		map = new WeakMap<object, CompartmentStackSanitizer>();
		host[COMPARTMENT_SANITIZER_KEY] = map;
	}
	return map;
}

/** @internal Registers a scoped stack trace sanitizer for a compartment global. */
export function registerCompartmentStackSanitizer(
	globalObject: object,
	sanitizer: CompartmentStackSanitizer,
): void {
	getCompartmentStackSanitizers().set(globalObject, sanitizer);
}

const PRELOWERED_COMPARTMENT_FNS = new WeakSet<object>();
const PRELOWERED_COMPARTMENT_3ARG_FNS = new WeakSet<object>();
const SHARED_PRELOWERED_FN_MAX_ENTRIES = 256;
const SHARED_PRELOWERED_FN_MAX_BYTES = 32 * 1024 * 1024;
const SHARED_PRELOWERED_FN_CACHE = new Map<
	string,
	{ fn: object; code: string; bytes: number }
>();
const SHARED_PRELOWERED_FN_BY_CODE = new Map<
	string,
	{ fn: object; sloppy: boolean; filename: string | undefined; key: string }
>();
let sharedPreloweredFnBytes = 0;

function sharedPreloweredFnKey(
	sloppy: boolean,
	filename: string | undefined,
	loweredCode: string,
): string {
	const len = loweredCode.length;
	const hash = hashContentFast(loweredCode);
	return `${sloppy ? '1' : '0'}:${len}:${hash}:${filename ?? ''}`;
}

const COMPARTMENT_FALLBACK_META = new WeakMap<
	object,
	{
		rawCode: string;
		filename?: string;
		sloppyRunner?: (scope: Record<string, unknown>) => unknown;
	}
>();

function isNonWritableIntrinsic(name: string): boolean {
	return name === 'NaN' || name === 'Infinity' || name === 'undefined';
}

function hasUseStrictDirective(source: string): boolean {
	let i = 0;
	const len = source.length;
	while (i < len) {
		while (i < len) {
			const c = source.charCodeAt(i);
			if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) {
				i++;
				continue;
			}
			if (c === 47 && i + 1 < len) {
				const n = source.charCodeAt(i + 1);
				if (n === 47) {
					i += 2;
					while (
						i < len &&
						source.charCodeAt(i) !== 10 &&
						source.charCodeAt(i) !== 13
					) {
						i++;
					}
					continue;
				}
				if (n === 42) {
					i += 2;
					while (
						i + 1 < len &&
						!(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)
					) {
						i++;
					}
					i += 2;
					continue;
				}
			}
			break;
		}
		if (i >= len) return false;
		const quote = source.charCodeAt(i);
		if (quote !== 39 && quote !== 34) return false;
		const start = i + 1;
		i = start;
		let escaped = false;
		while (i < len && source.charCodeAt(i) !== quote) {
			const c = source.charCodeAt(i);
			if (c === 92) {
				escaped = true;
				i += 2;
				continue;
			}
			if (c === 10 || c === 13) return false;
			i++;
		}
		if (i >= len) return false;
		const directiveText = source.slice(start, i);
		i++;
		let sawSep = false;
		while (i < len) {
			const c = source.charCodeAt(i);
			if (c === 32 || c === 9 || c === 11 || c === 12) {
				i++;
				continue;
			}
			if (c === 10 || c === 13 || c === 59) {
				sawSep = true;
				i++;
				continue;
			}
			if (c === 47 && i + 1 < len) {
				const n = source.charCodeAt(i + 1);
				if (n === 47) {
					i += 2;
					while (
						i < len &&
						source.charCodeAt(i) !== 10 &&
						source.charCodeAt(i) !== 13
					) {
						i++;
					}
					continue;
				}
				if (n === 42) {
					i += 2;
					while (
						i + 1 < len &&
						!(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)
					) {
						i++;
					}
					i += 2;
					continue;
				}
			}
			break;
		}
		if (!sawSep && i < len) return false;
		if (!escaped && directiveText === 'use strict') return true;
	}
	return false;
}

const BUMP_HEAP_SOURCE_URL_MAX_CHARS = 4096;

function hasSchemePrefix(value: string): boolean {
	if (value.length < 2) return false;
	const first = value.charCodeAt(0);
	if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) {
		return false;
	}
	for (let i = 1; i < value.length; i++) {
		const c = value.charCodeAt(i);
		if (c === 58) return true;
		if (!(
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 43 ||
			c === 45 ||
			c === 46
		)) {
			return false;
		}
	}
	return false;
}

function appendSourceUrl(code: string, filename?: string): string {
	if (!filename) return code;
	if (
		code.length > BUMP_HEAP_SOURCE_URL_MAX_CHARS &&
		typeof (globalThis as unknown as { __rw_lower_compartment_wasm?: unknown })
			.__rw_lower_compartment_wasm === 'function'
	) {
		return code;
	}
	if (code.indexOf('sourceURL=') !== -1 && /\/\/[#@]\s*sourceURL=/.test(code)) {
		return code;
	}
	let sanitized = filename;
	if (filename.indexOf('\r') !== -1 || filename.indexOf('\n') !== -1) {
		let out = '';
		let start = 0;
		for (let i = 0; i < filename.length; i++) {
			const c = filename.charCodeAt(i);
			if (c === 13 || c === 10) {
				if (i > start) out += filename.slice(start, i);
				start = i + 1;
			}
		}
		sanitized = start < filename.length ? out + filename.slice(start) : out;
	}
	return `${code}\n//# sourceURL=${sanitized}`;
}

function isIdentStartCode(c: number): boolean {
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentCharCode(c: number): boolean {
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 36
	);
}

/**
 * Fast pre-filter for `rewriteTypeofDocumentAll(code)`.
 * Avoids running the full pure-JS tokenizer over multi-megabyte bundles when
 * no `typeof` unary operand can possibly reference `.all`, `['all']`, or `["all"]`.
 */
const TYPEOF_DOC_ALL_HINT_RE = /\.\s*all\b|\[\s*['"`]all['"`]/;

function fastRewriteTypeofDocumentAll(code: string): string {
	let pos = code.indexOf('typeof');
	if (pos === -1 || !TYPEOF_DOC_ALL_HINT_RE.test(code)) {
		return code;
	}
	const len = code.length;
	while (pos !== -1) {
		const before = pos > 0 ? code.charCodeAt(pos - 1) : 0;
		const afterPos = pos + 6;
		const after = afterPos < len ? code.charCodeAt(afterPos) : 0;
		if (
			!isIdentCharCode(before) &&
			before !== 46 && // '.'
			!isIdentCharCode(after)
		) {
			let p = afterPos;
			let paren = 0;
			let bracket = 0;
			let brace = 0;
			const limit = Math.min(len, afterPos + 4096);
			let sawDot = false;
			while (p < limit) {
				const c = code.charCodeAt(p);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 11 ||
					c === 12
				) {
					p++;
					continue;
				}
				if (c === 47 && p + 1 < limit) {
					const n = code.charCodeAt(p + 1);
					if (n === 47) {
						p += 2;
						while (
							p < limit &&
							code.charCodeAt(p) !== 10 &&
							code.charCodeAt(p) !== 13
						) {
							p++;
						}
						continue;
					}
					if (n === 42) {
						p += 2;
						while (
							p + 1 < limit &&
							!(code.charCodeAt(p) === 42 && code.charCodeAt(p + 1) === 47)
						) {
							p++;
						}
						p += 2;
						continue;
					}
				}
				if (c === 40) {
					paren++;
					sawDot = false;
					p++;
					continue;
				}
				if (c === 41) {
					if (paren === 0) break;
					paren--;
					sawDot = false;
					p++;
					continue;
				}
				if (c === 91) {
					bracket++;
					sawDot = false;
					p++;
					continue;
				}
				if (c === 93) {
					if (bracket === 0) break;
					bracket--;
					sawDot = false;
					p++;
					continue;
				}
				if (c === 123) {
					if (paren === 0 && bracket === 0 && brace === 0) break;
					brace++;
					sawDot = false;
					p++;
					continue;
				}
				if (c === 125) {
					if (brace === 0) break;
					brace--;
					sawDot = false;
					p++;
					continue;
				}
				if (c === 46) {
					sawDot = true;
					p++;
					continue;
				}
				if (c === 63 && p + 1 < limit && code.charCodeAt(p + 1) === 46) {
					sawDot = true;
					p += 2;
					continue;
				}
				if (c === 39 || c === 34) {
					if (
						bracket > 0 &&
						p + 4 < len &&
						code.charCodeAt(p + 1) === 97 && // 'a'
						code.charCodeAt(p + 2) === 108 && // 'l'
						code.charCodeAt(p + 3) === 108 && // 'l'
						code.charCodeAt(p + 4) === c
					) {
						return rewriteTypeofDocumentAll(code);
					}
					const q = c;
					p++;
					while (p < limit) {
						const sc = code.charCodeAt(p);
						if (sc === 92) {
							p += 2;
							continue;
						}
						if (sc === q) {
							p++;
							break;
						}
						p++;
					}
					sawDot = false;
					continue;
				}
				if (isIdentStartCode(c)) {
					const wStart = p;
					p++;
					while (p < limit && isIdentCharCode(code.charCodeAt(p))) p++;
					if (
						sawDot &&
						p - wStart === 3 &&
						code.charCodeAt(wStart) === 97 && // 'a'
						code.charCodeAt(wStart + 1) === 108 && // 'l'
						code.charCodeAt(wStart + 2) === 108 // 'l'
					) {
						return rewriteTypeofDocumentAll(code);
					}
					sawDot = false;
					continue;
				}
				if (paren === 0 && bracket === 0 && brace === 0) {
					// Binary operator or statement boundary terminates typeof unary operand.
					if (
						c === 59 || // ;
						c === 44 || // ,
						c === 61 || // =
						c === 63 || // ?
						c === 58 || // :
						c === 38 || // &
						c === 124 || // |
						c === 60 || // <
						c === 62 || // >
						c === 43 || // +
						c === 45 || // -
						c === 42 || // *
						c === 47 || // /
						c === 37 || // %
						c === 94 || // ^
						c === 33 || // !
						c === 126 // ~
					) {
						break;
					}
				}
				sawDot = false;
				p++;
			}
			// If scan hit the 4096-char cap without closing, conservatively run exact pass.
			if (
				p >= limit &&
				limit < len &&
				(paren > 0 || bracket > 0 || brace > 0)
			) {
				return rewriteTypeofDocumentAll(code);
			}
		}
		pos = code.indexOf('typeof', afterPos);
	}
	return code;
}

const STRICT_ONLY_SYNTAX_ERROR_RE =
	/Strict mode code may not include a with statement|Octal literals are not allowed|Delete of an unqualified identifier|Duplicate parameter name|Unexpected eval or arguments in strict mode/i;

function isStrictOnlySyntaxError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const rec = err as { name?: unknown; message?: unknown };
	if (!(err instanceof SyntaxError) && rec.name !== 'SyntaxError') return false;
	return (
		typeof rec.message === 'string' &&
		STRICT_ONLY_SYNTAX_ERROR_RE.test(rec.message)
	);
}

const CLASSIC_TRAILER = '\n;undefined;';
let sharedCompartmentWithEval:
	((scope: Record<string, unknown>) => unknown) | null = null;
function getCompartmentWithEval(): (scope: Record<string, unknown>) => unknown {
	if (!sharedCompartmentWithEval) {
		sharedCompartmentWithEval = new Function(
			'__scope__',
			'with (__scope__) { return eval(__stomp_eval_src__); }',
		) as (scope: Record<string, unknown>) => unknown;
	}
	return sharedCompartmentWithEval;
}
const TOK_NONE = 0;
const TOK_REGEX_PRECEDER = 1 << 0;
const TOK_NON_STMT_START = 1 << 1;
const TOK_DOT_OR_QDOT = 1 << 2;
const TOK_HASH = 1 << 3;
const TOK_ELSE = 1 << 4;
const TOK_LBRACE_OR_COMMA = 1 << 5;
const TOK_NEW = 1 << 6;
const TOK_STMT_PREFIX = 1 << 7;

function isLineTermCode(c: number): boolean {
	return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
}

function isHorizWsCode(c: number): boolean {
	return c === 32 || c === 9 || c === 11 || c === 12 || c === 0xa0;
}

function isNumCharCode(c: number): boolean {
	return (
		(c >= 48 && c <= 57) ||
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		c === 95 ||
		c === 46
	);
}

const IDENT_BUF = new Int32Array(12);
const sharedScannerEncoder =
	typeof TextEncoder === 'function' ? new TextEncoder() : null;
const sharedScannerDecoder =
	typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;

interface CodeUnitView {
	codes: Uint8Array | Uint16Array;
	utf8: Uint8Array | null;
}

function toCodeUnitView(s: string): CodeUnitView {
	// All JS syntax tokens scanned by transformClassicCompartmentScript are ASCII
	// (< 0x80) and UTF-8 guarantees no multi-byte lead/continuation byte collides
	// with ASCII, so scanning the raw UTF-8 Uint8Array from TextEncoder skips the
	// O(N) JS UTF-8->UTF-16 decode loop and Uint16Array+Int32Array allocations.
	if (sharedScannerEncoder !== null && sharedScannerDecoder !== null) {
		const u8 = sharedScannerEncoder.encode(s);
		return { codes: u8, utf8: u8.length === s.length ? null : u8 };
	}
	const n = s.length;
	const out = new Uint16Array(n);
	for (let k = 0; k < n; k++) out[k] = s.charCodeAt(k);
	return { codes: out, utf8: null };
}

function sliceCodeUnitView(
	s: string,
	view: CodeUnitView,
	start: number,
	end: number,
): string {
	if (view.utf8 !== null && sharedScannerDecoder !== null) {
		return sharedScannerDecoder.decode(view.utf8.subarray(start, end));
	}
	return s.slice(start, end);
}

function codesEqualsAscii(
	codes: Uint8Array | Uint16Array,
	pos: number,
	word: string,
): boolean {
	const wlen = word.length;
	if (pos + wlen > codes.length) return false;
	for (let k = 0; k < wlen; k++) {
		if (codes[pos + k] !== word.charCodeAt(k)) return false;
	}
	return true;
}

function hasAsciiWordThis(
	codes: Uint8Array | Uint16Array,
	start: number,
	end: number,
): boolean {
	const limit = end - 3;
	for (let k = start; k < limit; k++) {
		if (
			codes[k] === 116 &&
			codes[k + 1] === 104 &&
			codes[k + 2] === 105 &&
			codes[k + 3] === 115
		) {
			return true;
		}
	}
	return false;
}

function scanIdent(
	codes: Uint8Array | Uint16Array,
	start: number,
	endLimit: number,
	firstCode: number,
): number {
	IDENT_BUF[0] = firstCode;
	let p = start + 1;
	let k = 1;
	while (p < endLimit) {
		const c = codes[p];
		if (!isIdentCharCode(c)) break;
		if (k < 12) IDENT_BUF[k] = c;
		k++;
		p++;
	}
	return p;
}

function identBufEquals(wordLen: number, lit: string): boolean {
	if (wordLen !== lit.length) return false;
	for (let k = 0; k < wordLen; k++) {
		if (IDENT_BUF[k] !== lit.charCodeAt(k)) return false;
	}
	return true;
}

function classifyIdentBufFlags(len: number): number {
	const c0 = IDENT_BUF[0];
	switch (len) {
		case 2:
			if (c0 === 105 && IDENT_BUF[1] === 110) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START; // in
			}
			if (c0 === 100 && IDENT_BUF[1] === 111) {
				return TOK_REGEX_PRECEDER | TOK_STMT_PREFIX; // do
			}
			if (c0 === 111 && IDENT_BUF[1] === 102) {
				return TOK_REGEX_PRECEDER; // of
			}
			return TOK_NONE;
		case 3:
			if (c0 === 110 && identBufEquals(len, 'new')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START | TOK_NEW;
			}
			if (c0 === 116 && identBufEquals(len, 'try')) {
				return TOK_STMT_PREFIX;
			}
			return TOK_NONE;
		case 4:
			if (c0 === 99 && identBufEquals(len, 'case')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			}
			if (c0 === 118 && identBufEquals(len, 'void')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			}
			if (c0 === 101 && identBufEquals(len, 'else')) {
				return TOK_REGEX_PRECEDER | TOK_ELSE | TOK_STMT_PREFIX;
			}
			return TOK_NONE;
		case 5:
			if (c0 === 116 && identBufEquals(len, 'throw')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			}
			if (c0 === 121 && identBufEquals(len, 'yield')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			}
			if (c0 === 97 && identBufEquals(len, 'await')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			}
			return TOK_NONE;
		case 6:
			if (c0 === 114 && identBufEquals(len, 'return')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			}
			if (c0 === 100 && identBufEquals(len, 'delete')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			}
			if (c0 === 116 && identBufEquals(len, 'typeof')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			}
			if (c0 === 101 && identBufEquals(len, 'export')) {
				return TOK_REGEX_PRECEDER;
			}
			return TOK_NONE;
		case 7:
			if (c0 === 100 && identBufEquals(len, 'default')) {
				return TOK_REGEX_PRECEDER;
			}
			if (c0 === 101 && identBufEquals(len, 'extends')) {
				return TOK_NON_STMT_START;
			}
			if (c0 === 102 && identBufEquals(len, 'finally')) {
				return TOK_STMT_PREFIX;
			}
			return TOK_NONE;
		case 10:
			if (c0 === 105 && identBufEquals(len, 'instanceof')) {
				return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			}
			return TOK_NONE;
		default:
			return TOK_NONE;
	}
}

function joinChunks(chunks: string[]): string {
	return chunks.join('');
}

function wordEquals(
	s: string,
	start: number,
	end: number,
	lit: string,
): boolean {
	const len = lit.length;
	if (end - start !== len) return false;
	for (let k = 0; k < len; k++) {
		if (s.charCodeAt(start + k) !== lit.charCodeAt(k)) return false;
	}
	return true;
}

function classifySingleCharFlags(c: number): number {
	switch (c) {
		case 40: // (
		case 91: // [
		case 59: // ;
			return TOK_REGEX_PRECEDER;
		case 123: // {
			return TOK_REGEX_PRECEDER | TOK_LBRACE_OR_COMMA;
		case 44: // ,
			return TOK_REGEX_PRECEDER | TOK_NON_STMT_START | TOK_LBRACE_OR_COMMA;
		case 58: // :
		case 63: // ?
		case 33: // !
		case 126: // ~
		case 38: // &
		case 124: // |
		case 94: // ^
		case 43: // +
		case 45: // -
		case 42: // *
		case 47: // /
		case 37: // %
		case 60: // <
		case 62: // >
		case 61: // =
			return TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
		case 46: // .
			return TOK_NON_STMT_START | TOK_DOT_OR_QDOT;
		case 35: // #
			return TOK_HASH;
		default:
			return TOK_NONE;
	}
}

/**
 * Rewrites top-level classic-script declarations (`var`, `function`, `class`,
 * `const`/`let`) so declarations persist across separate `<script>` evaluations
 * inside strict compartment eval without breaking strict-mode inner functions.
 */
const COMPARTMENT_DECL_KW_RE = /\b(?:var|function|class|let|const)\b/;
const COMPARTMENT_THIS_RE = /\bthis\b/;

function transformClassicCompartmentScript(
	code: string,
	rewriteSloppyThis = false,
): string {
	const hasTrailer = code.endsWith(CLASSIC_TRAILER);
	const body = hasTrailer ? code.slice(0, -CLASSIC_TRAILER.length) : code;
	if (
		!COMPARTMENT_DECL_KW_RE.test(body) &&
		(!rewriteSloppyThis ||
			body.indexOf('this') === -1 ||
			!COMPARTMENT_THIS_RE.test(body))
	) {
		return code;
	}

	const bodyView = toCodeUnitView(body);
	const codes = bodyView.codes;
	const n = codes.length;
	let i = 0;
	let braceDepth = 0;
	let parenDepth = 0;
	let bracketDepth = 0;
	const tplBraceStack: number[] = [];
	let prevFlags = TOK_REGEX_PRECEDER;
	let prevTokenEndLine = 0;
	let currentLine = 0;
	let atStmtStart = true;

	const isDepth0 = () =>
		braceDepth === 0 &&
		parenDepth === 0 &&
		bracketDepth === 0 &&
		tplBraceStack.length === 0;

	let wsSawNewline = false;
	const skipWsAndComments = (pos: number, stopOnNewline = false): number => {
		let p = pos;
		wsSawNewline = false;
		while (p < n) {
			const ch = codes[p];
			if (isLineTermCode(ch)) {
				wsSawNewline = true;
				if (stopOnNewline) return p;
				if (ch === 13 && p + 1 < n && codes[p + 1] === 10) p++;
				p++;
				continue;
			}
			if (isHorizWsCode(ch)) {
				p++;
				continue;
			}
			if (ch === 47 && p + 1 < n) {
				const next = codes[p + 1];
				if (next === 47) {
					p += 2;
					while (p < n && !isLineTermCode(codes[p])) p++;
					continue;
				}
				if (next === 42) {
					p += 2;
					while (
						p < n &&
						!(codes[p] === 42 && p + 1 < n && codes[p + 1] === 47)
					) {
						if (isLineTermCode(codes[p])) {
							wsSawNewline = true;
							if (stopOnNewline) return pos;
						}
						p++;
					}
					p += 2;
					continue;
				}
			}
			break;
		}
		return p;
	};

	const skipNonCode = (start: number): number => {
		const ch = codes[start];
		if (ch === 39 || ch === 34) {
			let p = start + 1;
			while (p < n) {
				const c = codes[p];
				if (c === 92) {
					p += 2;
					continue;
				}
				if (c === ch) return p + 1;
				p++;
			}
			return n;
		}
		if (ch === 96) {
			let p = start + 1;
			while (p < n) {
				const c = codes[p];
				if (c === 92) {
					p += 2;
					continue;
				}
				if (c === 96) return p + 1;
				if (c === 36 && p + 1 < n && codes[p + 1] === 123) {
					tplBraceStack.push(braceDepth);
					braceDepth++;
					return p + 2;
				}
				p++;
			}
			return n;
		}
		if (ch === 47 && start + 1 < n) {
			const next = codes[start + 1];
			if (next === 47) {
				let p = start + 2;
				while (p < n && !isLineTermCode(codes[p])) p++;
				return p;
			}
			if (next === 42) {
				let p = start + 2;
				while (
					p < n &&
					!(codes[p] === 42 && p + 1 < n && codes[p + 1] === 47)
				) {
					if (codes[p] === 10) currentLine++;
					p++;
				}
				return Math.min(n, p + 2);
			}
		}
		if (
			ch === 47 &&
			((prevFlags & TOK_REGEX_PRECEDER) !== 0 ||
				(prevTokenEndLine < currentLine && atStmtStart))
		) {
			let p = start + 1;
			let inClass = false;
			while (p < n) {
				const c = codes[p];
				if (c === 92) {
					p += 2;
					continue;
				}
				if (c === 10 || c === 13) return start + 1;
				if (c === 91) inClass = true;
				else if (c === 93 && inClass) inClass = false;
				else if (c === 47 && !inClass) {
					p++;
					while (p < n && isIdentCharCode(codes[p])) p++;
					return p;
				}
				p++;
			}
			return start + 1;
		}
		return -1;
	};

	const skipTemplateLiteral = (startPos: number): number => {
		let p = startPos + 1;
		while (p < n) {
			const c = codes[p];
			if (c === 92) {
				p += 2;
				continue;
			}
			if (c === 96) return p + 1;
			if (c === 36 && p + 1 < n && codes[p + 1] === 123) {
				const closeIdx = skipBalancedGroup(p + 1, 123, 125);
				if (closeIdx === -1) return n;
				p = closeIdx + 1;
				continue;
			}
			p++;
		}
		return n;
	};

	let scanPrevFlags = TOK_REGEX_PRECEDER;
	const skipScanAtom = (pos: number, localPrevFlags: number): number => {
		const c = codes[pos];
		if (isHorizWsCode(c)) {
			let p = pos + 1;
			while (p < n && isHorizWsCode(codes[p])) p++;
			scanPrevFlags = localPrevFlags;
			return p;
		}
		if (isLineTermCode(c)) {
			scanPrevFlags = localPrevFlags;
			return pos + 1;
		}
		if (c === 39 || c === 34) {
			let p = pos + 1;
			while (p < n) {
				const sc = codes[p];
				if (sc === 92) {
					p += 2;
					continue;
				}
				if (sc === c) {
					p++;
					break;
				}
				p++;
			}
			scanPrevFlags = TOK_NONE;
			return p;
		}
		if (c === 96) {
			scanPrevFlags = TOK_NONE;
			return skipTemplateLiteral(pos);
		}
		if (c === 47 && pos + 1 < n) {
			const next = codes[pos + 1];
			if (next === 47) {
				let p = pos + 2;
				while (p < n && !isLineTermCode(codes[p])) p++;
				scanPrevFlags = localPrevFlags;
				return p;
			}
			if (next === 42) {
				let p = pos + 2;
				while (
					p < n &&
					!(codes[p] === 42 && p + 1 < n && codes[p + 1] === 47)
				) {
					p++;
				}
				scanPrevFlags = localPrevFlags;
				return Math.min(n, p + 2);
			}
		}
		if (c === 47 && (localPrevFlags & TOK_REGEX_PRECEDER) !== 0) {
			let p = pos + 1;
			let inClass = false;
			while (p < n) {
				const rc = codes[p];
				if (rc === 92) {
					p += 2;
					continue;
				}
				if (rc === 10 || rc === 13) break;
				if (rc === 91) inClass = true;
				else if (rc === 93 && inClass) inClass = false;
				else if (rc === 47 && !inClass) {
					p++;
					while (p < n && isIdentCharCode(codes[p])) p++;
					break;
				}
				p++;
			}
			scanPrevFlags = TOK_NONE;
			return p;
		}
		return -1;
	};

	const skipBalancedGroup = (
		openPos: number,
		openCode: number,
		closeCode: number,
	): number => {
		if (openPos >= n || codes[openPos] !== openCode) return -1;
		let depth = 1;
		let p = openPos + 1;
		let localPrevFlags = classifySingleCharFlags(openCode);
		while (p < n) {
			const nextP = skipScanAtom(p, localPrevFlags);
			if (nextP !== -1) {
				p = nextP;
				localPrevFlags = scanPrevFlags;
				continue;
			}
			const c = codes[p];
			if (c === openCode) {
				depth++;
				localPrevFlags = classifySingleCharFlags(c);
				p++;
				continue;
			}
			if (c === closeCode) {
				depth--;
				if (depth === 0) return p;
				localPrevFlags = classifySingleCharFlags(c);
				p++;
				continue;
			}
			if (isIdentStartCode(c)) {
				const we = scanIdent(codes, p, n, c);
				localPrevFlags = classifyIdentBufFlags(we - p);
				p = we;
				continue;
			}
			localPrevFlags = classifySingleCharFlags(c);
			p++;
		}
		return -1;
	};

	const edits: Array<{ start: number; end: number; text: string }> = [];
	const hoistedFunctionDecls: string[] = [];
	const lexicalSyncNames: string[] = [];

	const rewriteSloppyThisInSource = (src: string): string => {
		if (
			!rewriteSloppyThis ||
			src.indexOf('this') === -1 ||
			!COMPARTMENT_THIS_RE.test(src)
		)
			return src;
		const srcView = toCodeUnitView(src);
		const srcCodes = srcView.codes;
		const len = srcCodes.length;
		let pos = 0;
		let prev = TOK_REGEX_PRECEDER;
		const out: string[] = [];
		let last = 0;
		const nextNonWsCode = (start: number): number => {
			let q = start;
			while (q < len) {
				const ch = srcCodes[q];
				if (isHorizWsCode(ch) || isLineTermCode(ch)) {
					q++;
					continue;
				}
				if (ch === 47 && q + 1 < len) {
					const nxt = srcCodes[q + 1];
					if (nxt === 47) {
						q += 2;
						while (q < len && srcCodes[q] !== 10 && srcCodes[q] !== 13) {
							q++;
						}
						continue;
					}
					if (nxt === 42) {
						q += 2;
						while (
							q < len &&
							!(srcCodes[q] === 42 && q + 1 < len && srcCodes[q + 1] === 47)
						) {
							q++;
						}
						q = Math.min(len, q + 2);
						continue;
					}
				}
				return ch;
			}
			return -1;
		};
		while (pos < len) {
			const c = srcCodes[pos];
			if (isHorizWsCode(c) || isLineTermCode(c)) {
				pos++;
				continue;
			}
			if (c === 39 || c === 34) {
				pos++;
				while (pos < len) {
					const sc = srcCodes[pos];
					if (sc === 92) {
						pos += 2;
						continue;
					}
					if (sc === c) {
						pos++;
						break;
					}
					pos++;
				}
				prev = TOK_NONE;
				continue;
			}
			if (c === 96) {
				let q = pos + 1;
				let tb = 0;
				let hasInterp = false;
				while (q < len) {
					const tc = srcCodes[q];
					if (tc === 92) {
						q += 2;
						continue;
					}
					if (tc === 36 && q + 1 < len && srcCodes[q + 1] === 123) {
						tb++;
						hasInterp = true;
						q += 2;
						continue;
					}
					if (tc === 125 && tb > 0) {
						tb--;
						q++;
						continue;
					}
					if (tc === 96 && tb === 0) {
						q++;
						break;
					}
					q++;
				}
				if (hasInterp) {
					if (hasAsciiWordThis(srcCodes, pos, q)) {
						let cur = pos + 1;
						while (cur < q) {
							const cc = srcCodes[cur];
							if (cc === 92) {
								cur += 2;
								continue;
							}
							if (cc === 36 && cur + 1 < q && srcCodes[cur + 1] === 123) {
								let d = 1;
								const exprStart = cur + 2;
								let ep = exprStart;
								while (ep < q && d > 0) {
									const ec = srcCodes[ep];
									if (ec === 92) {
										ep += 2;
										continue;
									}
									if (ec === 123) d++;
									else if (ec === 125) d--;
									if (d > 0) ep++;
								}
								const exprSlice = sliceCodeUnitView(
									src,
									srcView,
									exprStart,
									ep,
								);
								const innerRewritten = rewriteSloppyThisInSource(exprSlice);
								if (innerRewritten !== exprSlice) {
									out.push(
										sliceCodeUnitView(src, srcView, last, exprStart),
										innerRewritten,
									);
									last = ep;
								}
								cur = ep + 1;
								continue;
							}
							cur++;
						}
					}
				}
				pos = q;
				prev = TOK_NONE;
				continue;
			}
			if (c === 47 && pos + 1 < len) {
				const nxt = srcCodes[pos + 1];
				if (nxt === 47) {
					pos += 2;
					while (pos < len && srcCodes[pos] !== 10 && srcCodes[pos] !== 13) {
						pos++;
					}
					continue;
				}
				if (nxt === 42) {
					pos += 2;
					while (
						pos < len &&
						!(srcCodes[pos] === 42 && pos + 1 < len && srcCodes[pos + 1] === 47)
					) {
						pos++;
					}
					pos = Math.min(len, pos + 2);
					continue;
				}
			}
			if (c === 47 && (prev & TOK_REGEX_PRECEDER) !== 0) {
				pos++;
				let inClass = false;
				while (pos < len) {
					const rc = srcCodes[pos];
					if (rc === 92) {
						pos += 2;
						continue;
					}
					if (rc === 10 || rc === 13) break;
					if (rc === 91) inClass = true;
					else if (rc === 93 && inClass) inClass = false;
					else if (rc === 47 && !inClass) {
						pos++;
						while (pos < len && isIdentCharCode(srcCodes[pos])) pos++;
						break;
					}
					pos++;
				}
				prev = TOK_NONE;
				continue;
			}
			if (c === 63 && pos + 1 < len && srcCodes[pos + 1] === 46) {
				prev = TOK_NON_STMT_START | TOK_DOT_OR_QDOT;
				pos += 2;
				continue;
			}
			if (isIdentStartCode(c)) {
				const we = scanIdent(srcCodes, pos, len, c);
				const wl = we - pos;
				if (
					wl === 4 &&
					identBufEquals(wl, 'this') &&
					(prev & (TOK_DOT_OR_QDOT | TOK_HASH)) === 0
				) {
					const nxt = nextNonWsCode(we);
					const isPropKey = nxt === 58 && (prev & TOK_LBRACE_OR_COMMA) !== 0;
					const isMethodName = nxt === 40;
					if (!isPropKey && !isMethodName) {
						const rep =
							(prev & TOK_NEW) !== 0
								? '(__vdom_this__(this))'
								: '__vdom_this__(this)';
						out.push(sliceCodeUnitView(src, srcView, last, pos), rep);
						last = we;
					}
				}
				prev = classifyIdentBufFlags(wl);
				pos = we;
				continue;
			}
			prev = classifySingleCharFlags(c);
			pos++;
		}
		if (last === 0) return src;
		out.push(sliceCodeUnitView(src, srcView, last, len));
		return joinChunks(out);
	};

	const tryHoistFunctionDecl = (
		declStart: number,
		afterFnKw: number,
	): number => {
		let p = skipWsAndComments(afterFnKw);
		if (p < n && codes[p] === 42) p = skipWsAndComments(p + 1);
		if (p >= n || !isIdentStartCode(codes[p])) return -1;
		let fnEnd = p + 1;
		while (fnEnd < n && isIdentCharCode(codes[fnEnd])) fnEnd++;
		const fnName = sliceCodeUnitView(body, bodyView, p, fnEnd);
		const parenStart = skipWsAndComments(fnEnd);
		const parenEnd = skipBalancedGroup(parenStart, 40, 41);
		if (parenEnd === -1) return -1;
		const braceStart = skipWsAndComments(parenEnd + 1);
		const braceEnd = skipBalancedGroup(braceStart, 123, 125);
		if (braceEnd === -1) return -1;
		const declText = rewriteSloppyThisInSource(
			sliceCodeUnitView(body, bodyView, declStart, braceEnd + 1),
		);
		hoistedFunctionDecls.push(`globalThis.${fnName}=${declText};`);
		edits.push({ start: declStart, end: braceEnd + 1, text: ';' });
		return braceEnd + 1;
	};

	const tryRewriteClassDecl = (wordStart: number, wordEnd: number): number => {
		const namePos = skipWsAndComments(wordEnd);
		if (namePos >= n || !isIdentStartCode(codes[namePos])) return -1;
		const nameEnd = scanIdent(codes, namePos, n, codes[namePos]);
		let localPrevFlags = classifyIdentBufFlags(nameEnd - namePos);
		const clsName = sliceCodeUnitView(body, bodyView, namePos, nameEnd);
		let p = skipWsAndComments(nameEnd);
		let pDepth = 0;
		let bDepth = 0;
		while (p < n) {
			const nextP = skipScanAtom(p, localPrevFlags);
			if (nextP !== -1) {
				p = nextP;
				localPrevFlags = scanPrevFlags;
				continue;
			}
			const c = codes[p];
			if (c === 40) {
				pDepth++;
				localPrevFlags = TOK_REGEX_PRECEDER;
				p++;
				continue;
			}
			if (c === 41) {
				if (pDepth > 0) pDepth--;
				localPrevFlags = TOK_NONE;
				p++;
				continue;
			}
			if (c === 91) {
				bDepth++;
				localPrevFlags = TOK_REGEX_PRECEDER;
				p++;
				continue;
			}
			if (c === 93) {
				if (bDepth > 0) bDepth--;
				localPrevFlags = TOK_NONE;
				p++;
				continue;
			}
			if (c === 123) {
				if (pDepth === 0 && bDepth === 0) {
					const braceEnd = skipBalancedGroup(p, 123, 125);
					if (braceEnd === -1) return -1;
					edits.push({
						start: wordStart,
						end: wordStart,
						text: `__vdom_lex__.${clsName}=`,
					});
					if (braceEnd + 1 >= n || codes[braceEnd + 1] !== 59) {
						edits.push({
							start: braceEnd + 1,
							end: braceEnd + 1,
							text: ';',
						});
					}
					return braceEnd + 1;
				}
				const nestedEnd = skipBalancedGroup(p, 123, 125);
				if (nestedEnd === -1) return -1;
				p = nestedEnd + 1;
				localPrevFlags = TOK_NONE;
				continue;
			}
			if (isIdentStartCode(c)) {
				const we = scanIdent(codes, p, n, c);
				localPrevFlags = classifyIdentBufFlags(we - p);
				p = we;
				continue;
			}
			localPrevFlags = classifySingleCharFlags(c);
			p++;
		}
		return -1;
	};

	while (i < n) {
		const ch = codes[i];
		if (isLineTermCode(ch)) {
			if (ch === 13 && i + 1 < n && codes[i + 1] === 10) i++;
			currentLine++;
			i++;
			if (isDepth0() && (prevFlags & TOK_NON_STMT_START) === 0) {
				atStmtStart = true;
			}
			continue;
		}
		if (isHorizWsCode(ch)) {
			i++;
			continue;
		}

		if (ch === 39 || ch === 34 || ch === 96 || ch === 47) {
			const nextPos = skipNonCode(i);
			if (nextPos !== -1) {
				const nextCh = i + 1 < n ? codes[i + 1] : -1;
				if (ch !== 47 || (nextCh !== 47 && nextCh !== 42)) {
					prevFlags = TOK_NONE;
					prevTokenEndLine = currentLine;
					atStmtStart = false;
				}
				i = nextPos;
				continue;
			}
		}

		if (ch === 123) {
			braceDepth++;
			prevFlags = TOK_REGEX_PRECEDER | TOK_LBRACE_OR_COMMA;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i++;
			continue;
		}
		if (ch === 125) {
			if (
				tplBraceStack.length > 0 &&
				braceDepth - 1 === tplBraceStack[tplBraceStack.length - 1]
			) {
				tplBraceStack.pop();
				braceDepth--;
				i++;
				while (i < n) {
					const tc = codes[i];
					if (tc === 92) {
						i += 2;
						continue;
					}
					if (tc === 10) currentLine++;
					if (tc === 96) {
						i++;
						prevFlags = TOK_NONE;
						prevTokenEndLine = currentLine;
						break;
					}
					if (tc === 36 && i + 1 < n && codes[i + 1] === 123) {
						tplBraceStack.push(braceDepth);
						braceDepth++;
						i += 2;
						break;
					}
					i++;
				}
				continue;
			}
			if (braceDepth > 0) braceDepth--;
			prevFlags = TOK_NONE;
			prevTokenEndLine = currentLine;
			if (isDepth0()) atStmtStart = true;
			i++;
			continue;
		}
		if (ch === 40) {
			parenDepth++;
			prevFlags = TOK_REGEX_PRECEDER;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i++;
			continue;
		}
		if (ch === 41) {
			if (parenDepth > 0) parenDepth--;
			prevFlags = TOK_NONE;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i++;
			continue;
		}
		if (ch === 91) {
			bracketDepth++;
			prevFlags = TOK_REGEX_PRECEDER;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i++;
			continue;
		}
		if (ch === 93) {
			if (bracketDepth > 0) bracketDepth--;
			prevFlags = TOK_NONE;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i++;
			continue;
		}
		if (ch === 59) {
			prevFlags = TOK_REGEX_PRECEDER;
			prevTokenEndLine = currentLine;
			if (isDepth0()) atStmtStart = true;
			i++;
			continue;
		}

		if (isIdentStartCode(ch)) {
			const wordStart = i;
			const wordEnd = scanIdent(codes, i, n, ch);
			const wordLen = wordEnd - wordStart;
			const wordFlags = classifyIdentBufFlags(wordLen);
			const isThisWord = wordLen === 4 && identBufEquals(wordLen, 'this');

			if (isDepth0() && (prevFlags & TOK_DOT_OR_QDOT) === 0 && atStmtStart) {
				if (wordLen === 6 && identBufEquals(wordLen, 'export')) {
					return code;
				}
				if (wordLen === 6 && identBufEquals(wordLen, 'import')) {
					const afterImport = skipWsAndComments(wordEnd);
					const cNext = afterImport < n ? codes[afterImport] : -1;
					if (cNext !== 40 && cNext !== 46) {
						return code;
					}
				}
				if (
					wordLen === 8 &&
					identBufEquals(wordLen, 'function') &&
					(prevFlags & TOK_ELSE) === 0
				) {
					const hoistedEnd = tryHoistFunctionDecl(wordStart, wordEnd);
					if (hoistedEnd !== -1) {
						prevFlags = TOK_NONE;
						prevTokenEndLine = currentLine;
						atStmtStart = true;
						i = hoistedEnd;
						continue;
					}
				} else if (
					wordLen === 5 &&
					identBufEquals(wordLen, 'async') &&
					(prevFlags & TOK_ELSE) === 0
				) {
					const afterAsyncPos = skipWsAndComments(wordEnd, true);
					if (
						!wsSawNewline &&
						afterAsyncPos + 8 <= n &&
						codesEqualsAscii(codes, afterAsyncPos, 'function')
					) {
						const afterFn = afterAsyncPos + 8;
						if (afterFn >= n || !isIdentCharCode(codes[afterFn])) {
							const hoistedEnd = tryHoistFunctionDecl(wordStart, afterFn);
							if (hoistedEnd !== -1) {
								prevFlags = TOK_NONE;
								prevTokenEndLine = currentLine;
								atStmtStart = true;
								i = hoistedEnd;
								continue;
							}
						}
					}
				} else if (wordLen === 5 && identBufEquals(wordLen, 'class')) {
					const classEnd = tryRewriteClassDecl(wordStart, wordEnd);
					if (classEnd !== -1) {
						prevFlags = TOK_NONE;
						prevTokenEndLine = currentLine;
						atStmtStart = false;
						i = wordEnd;
						continue;
					}
				} else if (wordLen === 3 && identBufEquals(wordLen, 'var')) {
					const pendingVarEdits: Array<{
						start: number;
						end: number;
						text: string;
					}> = [{ start: wordStart, end: wordEnd, text: '' }];
					let p = wordEnd;
					let safeToRewrite = true;
					while (p < n) {
						p = skipWsAndComments(p);
						if (p >= n || !isIdentStartCode(codes[p])) {
							safeToRewrite = false;
							break;
						}
						const idStart = p;
						let idEnd = p + 1;
						while (idEnd < n && isIdentCharCode(codes[idEnd])) idEnd++;
						p = skipWsAndComments(idEnd, true);
						if (
							p < n &&
							codes[p] === 61 &&
							(p + 1 >= n || codes[p + 1] !== 61)
						) {
							p++;
							let rhsBrace = 0;
							let rhsParen = 0;
							let rhsBracket = 0;
							let rhsLastFlags = TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
							while (p < n) {
								const nextP = skipScanAtom(p, rhsLastFlags);
								if (nextP !== -1) {
									if (
										scanPrevFlags === rhsLastFlags &&
										isLineTermCode(codes[p]) &&
										rhsBrace === 0 &&
										rhsParen === 0 &&
										rhsBracket === 0
									) {
										const nlSkipped = skipWsAndComments(p);
										const nextCh = nlSkipped < n ? codes[nlSkipped] : -1;
										if (
											(rhsLastFlags & TOK_NON_STMT_START) === 0 &&
											nextCh !== -1 &&
											nextCh !== 46 && // .
											nextCh !== 40 && // (
											nextCh !== 91 && // [
											nextCh !== 44 && // ,
											nextCh !== 63 && // ?
											nextCh !== 58 && // :
											nextCh !== 43 && // +
											nextCh !== 45 && // -
											nextCh !== 42 && // *
											nextCh !== 47 && // /
											nextCh !== 37 && // %
											nextCh !== 38 && // &
											nextCh !== 124 && // |
											nextCh !== 94 && // ^
											nextCh !== 60 && // <
											nextCh !== 62 && // >
											nextCh !== 61 // =
										) {
											break;
										}
									}
									p = nextP;
									rhsLastFlags = scanPrevFlags;
									continue;
								}
								const rc = codes[p];
								if (rc === 123) rhsBrace++;
								else if (rc === 125) {
									if (rhsBrace > 0) rhsBrace--;
								} else if (rc === 40) rhsParen++;
								else if (rc === 41) {
									if (rhsParen > 0) rhsParen--;
								} else if (rc === 91) rhsBracket++;
								else if (rc === 93) {
									if (rhsBracket > 0) rhsBracket--;
								}
								if (rhsBrace === 0 && rhsParen === 0 && rhsBracket === 0) {
									if (rc === 44 || rc === 59) break;
								}
								if (
									(rc === 43 || rc === 45) &&
									p + 1 < n &&
									codes[p + 1] === rc
								) {
									rhsLastFlags = TOK_NONE;
									p += 2;
									continue;
								}
								if (isIdentStartCode(rc)) {
									const re = scanIdent(codes, p, n, rc);
									rhsLastFlags = classifyIdentBufFlags(re - p);
									p = re;
									continue;
								}
								rhsLastFlags = classifySingleCharFlags(rc);
								p++;
							}
						} else {
							const ident = sliceCodeUnitView(body, bodyView, idStart, idEnd);
							pendingVarEdits.push({
								start: idStart,
								end: idEnd,
								text: `void (${JSON.stringify(ident)} in globalThis||(globalThis.${ident}=void 0))`,
							});
						}
						if (p < n && codes[p] === 44) {
							p++;
							continue;
						}
						break;
					}
					if (safeToRewrite) {
						for (const edit of pendingVarEdits) {
							edits.push(edit);
						}
					}
				} else if (
					hasTrailer &&
					((wordLen === 5 && identBufEquals(wordLen, 'const')) ||
						(wordLen === 3 && identBufEquals(wordLen, 'let')))
				) {
					const namePos = skipWsAndComments(wordEnd);
					if (namePos < n && isIdentStartCode(codes[namePos])) {
						let nameEnd = namePos + 1;
						while (nameEnd < n && isIdentCharCode(codes[nameEnd])) nameEnd++;
						lexicalSyncNames.push(
							sliceCodeUnitView(body, bodyView, namePos, nameEnd),
						);
					}
				}
			}

			if (
				rewriteSloppyThis &&
				isThisWord &&
				(prevFlags & (TOK_DOT_OR_QDOT | TOK_HASH)) === 0
			) {
				const nextPos = skipWsAndComments(wordEnd);
				const nextCh = nextPos < n ? codes[nextPos] : -1;
				const isPropKey =
					nextCh === 58 && (prevFlags & TOK_LBRACE_OR_COMMA) !== 0;
				const isMethodName = nextCh === 40;
				if (!isPropKey && !isMethodName) {
					edits.push({
						start: wordStart,
						end: wordEnd,
						text:
							(prevFlags & TOK_NEW) !== 0
								? '(__vdom_this__(this))'
								: '__vdom_this__(this)',
					});
				}
			}

			prevFlags = wordFlags;
			prevTokenEndLine = currentLine;
			atStmtStart = (wordFlags & TOK_STMT_PREFIX) !== 0;
			i = wordEnd;
			continue;
		}

		if (ch === 63 && i + 1 < n && codes[i + 1] === 46) {
			prevFlags = TOK_NON_STMT_START | TOK_DOT_OR_QDOT;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i += 2;
			continue;
		}
		if (ch === 61 && i + 1 < n && codes[i + 1] === 62) {
			prevFlags = TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i += 2;
			continue;
		}
		if (ch >= 48 && ch <= 57) {
			let numEnd = i + 1;
			while (numEnd < n && isNumCharCode(codes[numEnd])) numEnd++;
			prevFlags = TOK_NONE;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i = numEnd;
			continue;
		}
		if ((ch === 43 || ch === 45) && i + 1 < n && codes[i + 1] === ch) {
			prevFlags = TOK_NONE;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i += 2;
			continue;
		}
		if (
			(ch === 61 || ch === 33 || ch === 60 || ch === 62) &&
			i + 1 < n &&
			codes[i + 1] === 61
		) {
			prevFlags = TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			if (i + 2 < n && codes[i + 2] === 61) i += 3;
			else i += 2;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			continue;
		}
		if (
			(ch === 38 || ch === 124 || ch === 63) &&
			i + 1 < n &&
			codes[i + 1] === ch
		) {
			prevFlags = TOK_REGEX_PRECEDER | TOK_NON_STMT_START;
			prevTokenEndLine = currentLine;
			atStmtStart = false;
			i += 2;
			continue;
		}
		prevFlags = classifySingleCharFlags(ch);
		prevTokenEndLine = currentLine;
		atStmtStart = false;
		i++;
	}

	if (
		edits.length === 0 &&
		hoistedFunctionDecls.length === 0 &&
		lexicalSyncNames.length === 0
	) {
		return code;
	}

	const editLen = edits.length;
	let rewritten: string;
	if (editLen === 0) {
		rewritten = body;
	} else if (editLen === 1) {
		const edit = edits[0];
		rewritten =
			(edit.start > 0 ? sliceCodeUnitView(body, bodyView, 0, edit.start) : '') +
			edit.text +
			(edit.end < n ? sliceCodeUnitView(body, bodyView, edit.end, n) : '');
	} else {
		let sorted = true;
		let prevStart = edits[0].start;
		for (let i = 1; i < editLen; i++) {
			const curStart = edits[i].start;
			if (curStart < prevStart) {
				sorted = false;
				break;
			}
			prevStart = curStart;
		}
		if (!sorted) edits.sort((a, b) => a.start - b.start);
		rewritten = '';
		let cursor = 0;
		for (let ei = 0; ei < editLen; ei++) {
			const edit = edits[ei];
			if (edit.start < cursor) continue;
			if (edit.start > cursor) {
				rewritten += sliceCodeUnitView(body, bodyView, cursor, edit.start);
			}
			if (edit.text.length > 0) rewritten += edit.text;
			cursor = edit.end;
		}
		if (cursor < n) {
			rewritten += sliceCodeUnitView(body, bodyView, cursor, n);
		}
	}

	const hoistPrefix =
		hoistedFunctionDecls.length > 0
			? `${joinChunks(hoistedFunctionDecls)}\n`
			: '';

	let lexSuffix = '';
	if (hasTrailer && lexicalSyncNames.length > 0) {
		const seenLex = new Set<string>();
		let lexOut = '\n';
		for (let i = 0; i < lexicalSyncNames.length; i++) {
			const nm = lexicalSyncNames[i];
			if (seenLex.has(nm)) continue;
			seenLex.add(nm);
			lexOut += `try{__vdom_lex__.${nm}=${nm};}catch{}`;
		}
		lexSuffix = lexOut;
	}

	if (hoistPrefix) {
		const rLen = rewritten.length;
		let dirPos = 0;
		while (dirPos < rLen) {
			let p = dirPos;
			while (p < rLen) {
				const c = rewritten.charCodeAt(p);
				if (isHorizWsCode(c) || isLineTermCode(c)) {
					p++;
					continue;
				}
				if (c === 47 && p + 1 < rLen) {
					const nxt = rewritten.charCodeAt(p + 1);
					if (nxt === 47) {
						p += 2;
						while (
							p < rLen &&
							rewritten.charCodeAt(p) !== 10 &&
							rewritten.charCodeAt(p) !== 13
						) {
							p++;
						}
						continue;
					}
					if (nxt === 42) {
						p += 2;
						while (
							p < rLen &&
							!(
								rewritten.charCodeAt(p) === 42 &&
								p + 1 < rLen &&
								rewritten.charCodeAt(p + 1) === 47
							)
						) {
							p++;
						}
						p = Math.min(rLen, p + 2);
						continue;
					}
				}
				break;
			}
			const q = p < rLen ? rewritten.charCodeAt(p) : -1;
			if (
				(q === 39 || q === 34) &&
				p + 12 <= rLen &&
				rewritten.charCodeAt(p + 11) === q &&
				wordEquals(rewritten, p + 1, p + 11, 'use strict')
			) {
				let after = p + 12;
				while (
					after < rLen &&
					(rewritten.charCodeAt(after) === 32 ||
						rewritten.charCodeAt(after) === 9)
				) {
					after++;
				}
				if (after < rLen && rewritten.charCodeAt(after) === 59) {
					dirPos = after + 1;
					continue;
				}
				if (
					after === rLen ||
					rewritten.charCodeAt(after) === 10 ||
					rewritten.charCodeAt(after) === 13
				) {
					dirPos = after;
					continue;
				}
			}
			break;
		}
		if (dirPos > 0) {
			return `${rewritten.slice(0, dirPos)}\n${hoistPrefix}${rewritten.slice(dirPos)}${lexSuffix}${hasTrailer ? CLASSIC_TRAILER : ''}`;
		}
	}

	return `${hoistPrefix}${rewritten}${lexSuffix}${hasTrailer ? CLASSIC_TRAILER : ''}`;
}

/** Creates an isolated execution backend for a StompRealm or StompVM context. */
export function createRealmBackend(
	mode: IsolationMode = 'auto',
	initialSandbox?: Record<string, unknown>,
	allowSloppyScripts = false,
	prelowerCompartment = true,
	evalTimeoutMs?: number,
): RealmBackend {
	const vm = tryGetNodeVM();
	const resolvedMode: Exclude<IsolationMode, 'auto'> =
		mode !== 'auto'
			? mode
			: vm
				? 'vm'
				: typeof document !== 'undefined' &&
					  typeof document.createElement === 'function' &&
					  document.documentElement
					? 'iframe'
					: 'compartment';

	if (resolvedMode === 'vm') {
		if (!vm) {
			throw new TypeError(
				'isolationMode "vm" requested, but node:vm is unavailable in this runtime',
			);
		}
		const boot = getSharedVmBootstrap(vm);
		const sandbox = initialSandbox ?? Object.create(null);
		const ctx = vm.createContext(sandbox);
		const TypeErrorCtor = boot.typeErrorScript.runInContext(
			ctx,
		) as ErrorConstructor;
		const SyntaxErrorCtor = boot.syntaxErrorScript.runInContext(
			ctx,
		) as ErrorConstructor;
		const wrapperFactory = boot.wrapperScript.runInContext(ctx) as (
			invoke: (args: unknown[]) => unknown,
			name: string,
			length: number,
		) => WrappedFunction;
		try {
			new vm.Script(
				`(function() {
					const origEval = globalThis.eval;
					const objToString = Object.prototype.toString;
					if (typeof origEval !== 'function') return;
					const trustedEval = function eval(code) {
						if (typeof code === 'string') return origEval(code);
						if (
							code !== null &&
							typeof code === 'object' &&
							objToString.call(code) === '[object TrustedScript]'
						) {
							return origEval(String(code));
						}
						return code;
					};
					Object.defineProperty(globalThis, 'eval', {
						value: trustedEval,
						writable: true,
						configurable: true,
						enumerable: false,
					});
				})()`,
			).runInContext(ctx);
		} catch {
			// Ignore if eval cannot be wrapped in this context.
		}

		const runOpts =
			typeof evalTimeoutMs === 'number' && evalTimeoutMs > 0
				? { timeout: Math.max(1, Math.floor(evalTimeoutMs)) }
				: undefined;

		return {
			mode: 'vm',
			globalObject: ctx,
			TypeErrorCtor,
			SyntaxErrorCtor,
			compileRaw(code: string, filename?: string): unknown {
				return new vm.Script(fastRewriteTypeofDocumentAll(code), { filename });
			},
			runCompiled(compiled: unknown): unknown {
				return (
					compiled as {
						runInContext: (
							c: Record<string, unknown>,
							o?: { timeout?: number },
						) => unknown;
					}
				).runInContext(ctx, runOpts);
			},
			evalRaw(code: string, filename = 'stomp-realm.js'): unknown {
				const script = new vm.Script(fastRewriteTypeofDocumentAll(code), {
					filename,
				});
				return script.runInContext(ctx, runOpts);
			},
			createWrappedFunction(invoke, name, length) {
				return wrapperFactory(invoke, name, length);
			},
			installEnvironment(env, consoleHook, onLocalStorageChange) {
				const installer = boot.envInstallerScript.runInContext(ctx) as (
					bridge: Record<string, unknown>,
				) => StorageEventDispatcher;
				const ret = installer(
					createEnvironmentBridge(env, consoleHook, onLocalStorageChange),
				);
				if (
					typeof DOMException === 'function' &&
					!Object.prototype.hasOwnProperty.call(ctx, 'DOMException')
				) {
					Object.defineProperty(ctx, 'DOMException', {
						value: DOMException,
						writable: true,
						configurable: true,
						enumerable: false,
					});
				}
				boot.es2024PolyfillScript.runInContext(ctx);
				return ret;
			},
			freezeIntrinsics() {
				boot.freezeScript.runInContext(ctx);
			},
			dispose() {
				// Release references on the sandbox object if possible.
			},
		};
	}

	if (resolvedMode === 'iframe') {
		const iframe = document.createElement('iframe');
		iframe.style.display = 'none';
		iframe.setAttribute('aria-hidden', 'true');
		document.documentElement.appendChild(iframe);
		const win = iframe.contentWindow as unknown as Record<string, unknown> & {
			eval: (code: string) => unknown;
			TypeError: ErrorConstructor;
			SyntaxError: ErrorConstructor;
		};
		if (!win) {
			iframe.remove();
			throw new TypeError('Failed to initialize isolated iframe realm');
		}
		if (initialSandbox) {
			for (const k in initialSandbox) {
				if (Object.prototype.hasOwnProperty.call(initialSandbox, k)) {
					win[k] = initialSandbox[k];
				}
			}
		}
		const wrapperFactory = win.eval(REALM_WRAPPER_FACTORY_SOURCE) as (
			invoke: (args: unknown[]) => unknown,
			name: string,
			length: number,
		) => WrappedFunction;

		return {
			mode: 'iframe',
			globalObject: win,
			TypeErrorCtor: win.TypeError,
			SyntaxErrorCtor: win.SyntaxError,
			evalRaw(code: string): unknown {
				return win.eval(fastRewriteTypeofDocumentAll(code));
			},
			createWrappedFunction(invoke, name, length) {
				return wrapperFactory(invoke, name, length);
			},
			installEnvironment(env, consoleHook, onLocalStorageChange) {
				const installer = win.eval(REALM_ENV_INSTALLER_SOURCE) as (
					bridge: Record<string, unknown>,
				) => StorageEventDispatcher;
				return installer(
					createEnvironmentBridge(env, consoleHook, onLocalStorageChange),
				);
			},
			freezeIntrinsics() {
				win.eval(FREEZE_INTRINSICS_SOURCE);
			},
			dispose() {
				iframe.remove();
			},
		};
	}

	// Pure-JS compartment fallback for Workers/ServiceWorkers or explicit
	// `isolationMode: 'compartment'`. Keeps all realm globals isolated from
	// host `globalThis`.
	const backing: Record<string, unknown> =
		initialSandbox ?? Object.create(null);
	const lexicalEnv: Record<string, unknown> = Object.create(null);
	const deletedIntrinsics = new Set<PropertyKey>();

	for (const [name, value] of [
		['NaN', NaN],
		['Infinity', Infinity],
		['undefined', undefined],
	] as const) {
		if (!Object.prototype.hasOwnProperty.call(backing, name)) {
			Object.defineProperty(backing, name, {
				value,
				writable: false,
				enumerable: false,
				configurable: false,
			});
		}
	}

	let enteringCompartment = false;
	let pendingEvalPayload: string | null = null;
	const stackSanitizers = getCompartmentStackSanitizers();
	const runWithSanitizer = <T>(fn: () => T): T => {
		const sanitizer = stackSanitizers.get(compartmentGlobal);
		if (!sanitizer) return fn();
		const ErrorObj = Error as unknown as {
			prepareStackTrace?: (
				err: Error,
				sites: Array<{ toString(): string }>,
			) => unknown;
		};
		const prevDesc = Object.getOwnPropertyDescriptor(
			ErrorObj,
			'prepareStackTrace',
		);
		const scopedPrepare = (
			err: Error,
			sites: Array<{ toString(): string }>,
		): string => {
			const name = err?.name || 'Error';
			const message = err?.message || '';
			const header = message ? `${name}: ${message}` : name;
			const lines = [header];
			for (let i = 0; i < sites.length; i++) {
				lines.push(`    at ${sites[i].toString()}`);
			}
			return sanitizer(lines.join('\n'));
		};
		let installed = false;
		try {
			Object.defineProperty(ErrorObj, 'prepareStackTrace', {
				value: scopedPrepare,
				writable: true,
				enumerable: false,
				configurable: true,
			});
			installed = true;
		} catch {
			// Host Error.prepareStackTrace is non-configurable.
		}
		try {
			return fn();
		} finally {
			if (installed && ErrorObj.prepareStackTrace === scopedPrepare) {
				if (prevDesc) {
					Object.defineProperty(ErrorObj, 'prepareStackTrace', prevDesc);
				} else {
					delete ErrorObj.prepareStackTrace;
				}
			}
		}
	};

	const buildCompartmentRunner = (
		transformed: string,
		forceStrict: boolean,
		filename?: string,
	): ((scope: Record<string, unknown>) => unknown) => {
		const payload = appendSourceUrl(
			forceStrict && !hasUseStrictDirective(transformed)
				? `'use strict';\n${transformed}`
				: transformed,
			filename,
		);
		// Parse-validate during compileRaw so SyntaxErrors surface as host SyntaxErrors
		// instead of being deferred into runCompiled and wrapped as cross-realm TypeErrors.
		// eslint-disable-next-line no-new-func
		new Function(payload);
		return function runWithScope(
			this: unknown,
			scope: Record<string, unknown>,
		) {
			const prevPayload = pendingEvalPayload;
			pendingEvalPayload = payload;
			try {
				return getCompartmentWithEval().call(this, scope);
			} finally {
				pendingEvalPayload = prevPayload;
			}
		};
	};

	const runCompartmentRunner = (
		runner: (scope: Record<string, unknown>) => unknown,
	): unknown =>
		runWithSanitizer(() => {
			const prevEntering = enteringCompartment;
			enteringCompartment = true;
			try {
				return runner.call(compartmentGlobal, withScopeProxy);
			} finally {
				enteringCompartment = prevEntering;
			}
		});

	const tryCompilePrelowered = (
		code: string,
		sloppy: boolean,
		filename?: string,
	): object | null => {
		if (!prelowerCompartment) return null;
		const lowered = lowerCompartmentScript(code, { allowSloppy: sloppy });
		if (!lowered.prelowered) return null;
		const direct = SHARED_PRELOWERED_FN_BY_CODE.get(lowered.code);
		if (
			direct !== undefined &&
			direct.sloppy === sloppy &&
			direct.filename === filename
		) {
			const entry = SHARED_PRELOWERED_FN_CACHE.get(direct.key);
			if (entry !== undefined) {
				SHARED_PRELOWERED_FN_CACHE.delete(direct.key);
				SHARED_PRELOWERED_FN_CACHE.set(direct.key, entry);
			}
			return direct.fn;
		}
		const key = sharedPreloweredFnKey(sloppy, filename, lowered.code);
		const cached = SHARED_PRELOWERED_FN_CACHE.get(key);
		if (cached !== undefined && cached.code === lowered.code) {
			SHARED_PRELOWERED_FN_CACHE.delete(key);
			SHARED_PRELOWERED_FN_CACHE.set(key, cached);
			SHARED_PRELOWERED_FN_BY_CODE.set(lowered.code, {
				fn: cached.fn,
				sloppy,
				filename,
				key,
			});
			return cached.fn;
		}
		try {
			const fn = new Function(
				'__vdom_env__',
				'__vdom_this__',
				'__vdom_lex__',
				'window',
				'self',
				'globalThis',
				appendSourceUrl(lowered.code, filename),
			);
			PRELOWERED_COMPARTMENT_3ARG_FNS.add(fn);
			const entryBytes = lowered.code.length;
			if (entryBytes <= SHARED_PRELOWERED_FN_MAX_BYTES) {
				if (
					SHARED_PRELOWERED_FN_CACHE.size >= SHARED_PRELOWERED_FN_MAX_ENTRIES ||
					(SHARED_PRELOWERED_FN_CACHE.size > 0 &&
						sharedPreloweredFnBytes + entryBytes >
							SHARED_PRELOWERED_FN_MAX_BYTES)
				) {
					const targetSize =
						SHARED_PRELOWERED_FN_CACHE.size >= SHARED_PRELOWERED_FN_MAX_ENTRIES
							? SHARED_PRELOWERED_FN_MAX_ENTRIES -
								Math.max(1, SHARED_PRELOWERED_FN_MAX_ENTRIES >> 3)
							: SHARED_PRELOWERED_FN_MAX_ENTRIES - 1;
					for (const [oldestKey, oldest] of SHARED_PRELOWERED_FN_CACHE) {
						SHARED_PRELOWERED_FN_CACHE.delete(oldestKey);
						sharedPreloweredFnBytes = Math.max(
							0,
							sharedPreloweredFnBytes - oldest.bytes,
						);
						const byCode = SHARED_PRELOWERED_FN_BY_CODE.get(oldest.code);
						if (byCode !== undefined && byCode.key === oldestKey) {
							SHARED_PRELOWERED_FN_BY_CODE.delete(oldest.code);
						}
						if (
							SHARED_PRELOWERED_FN_CACHE.size <= targetSize &&
							sharedPreloweredFnBytes + entryBytes <=
								SHARED_PRELOWERED_FN_MAX_BYTES
						) {
							break;
						}
					}
				}
				SHARED_PRELOWERED_FN_CACHE.set(key, {
					fn,
					code: lowered.code,
					bytes: entryBytes,
				});
				SHARED_PRELOWERED_FN_BY_CODE.set(lowered.code, {
					fn,
					sloppy,
					filename,
					key,
				});
				sharedPreloweredFnBytes += entryBytes;
			}
			return fn;
		} catch (err) {
			if (
				err instanceof SyntaxError ||
				(err &&
					typeof err === 'object' &&
					(err as { name?: unknown }).name === 'SyntaxError')
			) {
				return null;
			}
			if (!sloppy && isStrictOnlySyntaxError(err)) {
				return null;
			}
			throw err;
		}
	};

	const runPrelowered3Arg = (fn: object): unknown =>
		runWithSanitizer(() =>
			(
				fn as (
					env: Record<string, unknown>,
					normThis: (v: unknown) => unknown,
					lex: Record<string, unknown>,
					win: Record<string, unknown>,
					selfRef: Record<string, unknown>,
					globalRef: Record<string, unknown>,
				) => unknown
			).call(
				compartmentGlobal,
				compartmentGlobal,
				resolveCompartmentThis,
				lexicalEnv,
				compartmentGlobal,
				compartmentGlobal,
				compartmentGlobal,
			),
		);

	const COMPARTMENT_FN_CACHE_MAX = 128;
	const COMPARTMENT_FN_CACHE_MAX_BYTES = 256 * 1024;
	const COMPARTMENT_FN_CACHE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
	type PreloweredFnFactory = (
		env: Record<string, unknown>,
		normThis: (v: unknown) => unknown,
		lex: Record<string, unknown>,
		win: Record<string, unknown>,
		selfRef: Record<string, unknown>,
		globalRef: Record<string, unknown>,
	) => (...args: unknown[]) => unknown;
	interface CompartmentFnCacheEntry {
		readonly params: string;
		readonly body: string;
		readonly factory: PreloweredFnFactory;
		readonly sloppy: boolean;
		readonly strictBody: boolean;
		readonly needsThisWrapper: boolean;
		readonly bytes: number;
	}
	const compartmentFnCache = new Map<string, CompartmentFnCacheEntry>();
	let compartmentFnCacheBytes = 0;

	const runCompartmentWithProxy = (
		code: string,
		forceStrict: boolean,
		filename?: string,
	): unknown => {
		const normalized = fastRewriteTypeofDocumentAll(code);
		const transformed = transformClassicCompartmentScript(
			normalized,
			!forceStrict,
		);
		const runner = buildCompartmentRunner(transformed, forceStrict, filename);
		try {
			return runCompartmentRunner(runner);
		} catch (err) {
			if (forceStrict && isStrictOnlySyntaxError(err)) {
				const sloppyTransformed = transformClassicCompartmentScript(
					normalized,
					true,
				);
				return runCompartmentRunner(
					buildCompartmentRunner(sloppyTransformed, false, filename),
				);
			}
			throw err;
		}
	};

	const runCompartment = (
		code: string,
		forceStrict = !allowSloppyScripts,
		filename?: string,
	): unknown => {
		const preloweredFn = tryCompilePrelowered(code, !forceStrict, filename);
		if (preloweredFn) {
			return runPrelowered3Arg(preloweredFn);
		}
		return runCompartmentWithProxy(code, forceStrict, filename);
	};

	const compartmentEval = (src: unknown): unknown => {
		if (typeof src === 'string') return runCompartment(src);
		if (
			src !== null &&
			typeof src === 'object' &&
			Object.prototype.toString.call(src) === '[object TrustedScript]'
		) {
			return runCompartment(String(src));
		}
		return src;
	};

	const wrapCompartmentFunction = (
		compiled: (...args: unknown[]) => unknown,
		isStrict = false,
	): ((...args: unknown[]) => unknown) => {
		const wrappedFn = function (
			this: unknown,
			...callArgs: unknown[]
		): unknown {
			if (new.target) {
				return Reflect.construct(compiled, callArgs, new.target);
			}
			const callThis = isStrict
				? this === globalThis
					? compartmentGlobal
					: this
				: this === undefined || this === null || this === globalThis
					? compartmentGlobal
					: this;
			return Reflect.apply(compiled, callThis, callArgs);
		};
		try {
			Object.defineProperty(wrappedFn, 'length', {
				value: compiled.length,
				configurable: true,
			});
		} catch {
			// Ignore non-configurable length failures.
		}
		return wrappedFn;
	};

	const tryCompilePreloweredFunction = (
		fnExpr: string,
		sloppy: boolean,
	): PreloweredFnFactory | null => {
		const lowered = lowerCompartmentScript(fnExpr, { allowSloppy: sloppy });
		if (!lowered.prelowered) return null;
		try {
			return new Function(
				'__vdom_env__',
				'__vdom_this__',
				'__vdom_lex__',
				'window',
				'self',
				'globalThis',
				lowered.code,
			) as PreloweredFnFactory;
		} catch (err) {
			if (
				err instanceof SyntaxError ||
				(err &&
					typeof err === 'object' &&
					(err as { name?: unknown }).name === 'SyntaxError')
			) {
				return null;
			}
			throw err;
		}
	};

	const compartmentFunction = function Function(...fnArgs: unknown[]): unknown {
		const body = fnArgs.length > 0 ? String(fnArgs[fnArgs.length - 1]) : '';
		let params = '';
		if (fnArgs.length === 2) {
			params = String(fnArgs[0]);
		} else if (fnArgs.length > 2) {
			params = String(fnArgs[0]);
			for (let i = 1; i < fnArgs.length - 1; i++) {
				params += `, ${String(fnArgs[i])}`;
			}
		}

		if (prelowerCompartment) {
			const totalLen = params.length + body.length;
			const cacheable = totalLen <= COMPARTMENT_FN_CACHE_MAX_BYTES;
			let cacheKey = '';
			if (cacheable) {
				cacheKey = `${allowSloppyScripts ? '1' : '0'}:${params.length}:${body.length}:${hashContentPairFast(params, body)}`;
				const cached = compartmentFnCache.get(cacheKey);
				if (cached && cached.params === params && cached.body === body) {
					const compiled = runWithSanitizer(() =>
						cached.factory.call(
							compartmentGlobal,
							compartmentGlobal,
							resolveCompartmentThis,
							lexicalEnv,
							compartmentGlobal,
							compartmentGlobal,
							compartmentGlobal,
						),
					);
					return cached.needsThisWrapper
						? wrapCompartmentFunction(compiled, cached.strictBody)
						: compiled;
				}
			}

			const fnExpr = `(function(${params}\n) {\n${body}\n})`;
			const bodyIsStrict = hasUseStrictDirective(body);
			let sloppy = allowSloppyScripts;
			let factory = tryCompilePreloweredFunction(fnExpr, sloppy);
			if (!factory && !sloppy) {
				// Retry sloppy pre-lowering for strict-only syntax (e.g. duplicate params, octal literals)
				// while still isolating `this` via `__vdom_this__(this)` and globals via `__vdom_env__`.
				const sloppyFactory = tryCompilePreloweredFunction(fnExpr, true);
				if (sloppyFactory) {
					factory = sloppyFactory;
					sloppy = true;
				}
			}
			if (factory) {
				// In sloppy pre-lowered mode, bare `this` is already normalized via
				// `__vdom_this__(this)` and explicit `'use strict'` scopes stay strict.
				// In strict pre-lowered mode, wrap only when `this` appears; when the
				// user body itself declares `'use strict'`, preserve `undefined`/`null`.
				const refsThis = body.includes('this') || params.includes('this');
				const needsThisWrapper = bodyIsStrict ? refsThis : !sloppy && refsThis;
				if (cacheable) {
					const prev = compartmentFnCache.get(cacheKey);
					if (prev) {
						compartmentFnCacheBytes = Math.max(
							0,
							compartmentFnCacheBytes - prev.bytes,
						);
						compartmentFnCache.delete(cacheKey);
					}
					if (
						compartmentFnCache.size >= COMPARTMENT_FN_CACHE_MAX ||
						(compartmentFnCache.size > 0 &&
							compartmentFnCacheBytes + totalLen >
								COMPARTMENT_FN_CACHE_MAX_TOTAL_BYTES)
					) {
						const targetSize =
							compartmentFnCache.size >= COMPARTMENT_FN_CACHE_MAX
								? COMPARTMENT_FN_CACHE_MAX -
									Math.max(1, COMPARTMENT_FN_CACHE_MAX >> 3)
								: COMPARTMENT_FN_CACHE_MAX - 1;
						for (const [oldestKey, oldest] of compartmentFnCache) {
							compartmentFnCache.delete(oldestKey);
							compartmentFnCacheBytes = Math.max(
								0,
								compartmentFnCacheBytes - oldest.bytes,
							);
							if (
								compartmentFnCache.size <= targetSize &&
								compartmentFnCacheBytes + totalLen <=
									COMPARTMENT_FN_CACHE_MAX_TOTAL_BYTES
							) {
								break;
							}
						}
					}
					compartmentFnCache.set(cacheKey, {
						params,
						body,
						factory,
						sloppy,
						strictBody: bodyIsStrict,
						needsThisWrapper,
						bytes: totalLen,
					});
					compartmentFnCacheBytes += totalLen;
				}
				const compiled = runWithSanitizer(() =>
					factory.call(
						compartmentGlobal,
						compartmentGlobal,
						resolveCompartmentThis,
						lexicalEnv,
						compartmentGlobal,
						compartmentGlobal,
						compartmentGlobal,
					),
				);
				return needsThisWrapper
					? wrapCompartmentFunction(compiled, bodyIsStrict)
					: compiled;
			}
		}

		// Seamless fallback to `with (__scope__)` for `prelowerCompartment: false`,
		// direct `eval(...)`, `with (...)`, or SyntaxError validation.
		const bodyIsStrict = hasUseStrictDirective(body);
		let compiled: (...args: unknown[]) => unknown;
		if (allowSloppyScripts) {
			compiled = runCompartmentWithProxy(
				`(function(${params}\n) {\n${body}\n})`,
				false,
			) as (...args: unknown[]) => unknown;
		} else {
			try {
				compiled = runCompartmentWithProxy(
					`(function(${params}\n) { 'use strict';\n${body}\n})`,
					true,
				) as (...args: unknown[]) => unknown;
			} catch (err) {
				if (!isStrictOnlySyntaxError(err)) {
					throw err;
				}
				compiled = runCompartmentWithProxy(
					`(function(${params}\n) {\n${body}\n})`,
					false,
				) as (...args: unknown[]) => unknown;
			}
		}
		return wrapCompartmentFunction(compiled, bodyIsStrict);
	};
	Object.defineProperty(compartmentFunction, 'prototype', {
		value: Function.prototype,
		writable: false,
		enumerable: false,
		configurable: false,
	});

	const intrinsics: Record<string, unknown> = {
		eval: compartmentEval,
		Object,
		Function: compartmentFunction,
		Array,
		String,
		Number,
		Boolean,
		Symbol,
		BigInt,
		Math,
		Date,
		RegExp,
		Error,
		TypeError,
		RangeError,
		ReferenceError,
		SyntaxError,
		URIError,
		EvalError,
		Promise,
		Map,
		Set,
		WeakMap,
		WeakSet,
		JSON,
		Reflect,
		Proxy,
		Uint8Array,
		Int8Array,
		Uint8ClampedArray,
		Uint16Array,
		Int16Array,
		Uint32Array,
		Int32Array,
		Float32Array,
		Float64Array,
		ArrayBuffer,
		DataView,
		AggregateError,
		URL,
		URLSearchParams,
		Headers,
		Request,
		Response,
		AbortController,
		AbortSignal,
		TextEncoder,
		TextDecoder,
		parseInt,
		parseFloat,
		isNaN,
		isFinite,
		encodeURI,
		decodeURI,
		encodeURIComponent,
		decodeURIComponent,
		NaN,
		Infinity,
		undefined,
	};
	for (const optGlobal of [
		'BigInt64Array',
		'BigUint64Array',
		'Intl',
		'escape',
		'unescape',
		'SharedArrayBuffer',
		'Atomics',
		'WeakRef',
		'FinalizationRegistry',
		'WebAssembly',
		'DOMException',
		'queueMicrotask',
		'structuredClone',
		'atob',
		'btoa',
		'Float16Array',
		'Iterator',
		'SuppressedError',
		'DisposableStack',
		'AsyncDisposableStack',
	]) {
		const val = (globalThis as Record<string, unknown>)[optGlobal];
		if (val !== undefined) {
			intrinsics[optGlobal] = val;
		}
	}
	const resolveCompartmentThis = (v: unknown): unknown =>
		v === undefined || v === null || v === globalThis ? compartmentGlobal : v;

	const useDirectGlobal = initialSandbox === undefined;
	if (useDirectGlobal) {
		for (const selfKey of ['globalThis', 'self', 'window'] as const) {
			Object.defineProperty(backing, selfKey, {
				value: backing,
				writable: true,
				enumerable: false,
				configurable: true,
			});
		}
		for (const key of Object.keys(intrinsics)) {
			if (isNonWritableIntrinsic(key)) continue;
			Object.defineProperty(backing, key, {
				value: intrinsics[key],
				writable: true,
				enumerable: false,
				configurable: true,
			});
		}
	}

	const intrinsicKeys = useDirectGlobal ? [] : Object.keys(intrinsics);
	const compartmentGlobal: Record<string, unknown> = useDirectGlobal
		? backing
		: new Proxy(backing, {
				has(target, prop) {
					if (prop === 'globalThis' || prop === 'self' || prop === 'window') {
						return true;
					}
					if (Reflect.has(target, prop)) {
						return true;
					}
					if (
						typeof prop === 'string' &&
						!deletedIntrinsics.has(prop) &&
						Object.prototype.hasOwnProperty.call(intrinsics, prop)
					) {
						return true;
					}
					return false;
				},
				get(target, prop, receiver) {
					if (prop in target) {
						return Reflect.get(target, prop, receiver);
					}
					if (prop === 'globalThis' || prop === 'self' || prop === 'window') {
						return compartmentGlobal;
					}
					if (
						typeof prop === 'string' &&
						!deletedIntrinsics.has(prop) &&
						Object.prototype.hasOwnProperty.call(intrinsics, prop)
					) {
						return intrinsics[prop];
					}
					return undefined;
				},
				getOwnPropertyDescriptor(target, prop) {
					const own = Reflect.getOwnPropertyDescriptor(target, prop);
					if (own !== undefined) {
						return own;
					}
					if (prop === 'globalThis' || prop === 'self' || prop === 'window') {
						return {
							value: compartmentGlobal,
							writable: true,
							enumerable: false,
							configurable: true,
						};
					}
					if (
						typeof prop === 'string' &&
						!deletedIntrinsics.has(prop) &&
						Object.prototype.hasOwnProperty.call(intrinsics, prop)
					) {
						const isLocked = isNonWritableIntrinsic(prop);
						return {
							value: intrinsics[prop],
							writable: !isLocked,
							enumerable: false,
							configurable: !isLocked,
						};
					}
					return undefined;
				},
				ownKeys(target) {
					const keys = new Set<string | symbol>(Reflect.ownKeys(target));
					keys.add('globalThis');
					keys.add('self');
					keys.add('window');
					for (let i = 0; i < intrinsicKeys.length; i++) {
						const k = intrinsicKeys[i];
						if (!deletedIntrinsics.has(k)) {
							keys.add(k);
						}
					}
					return Array.from(keys);
				},
				defineProperty(target, prop, desc) {
					if (typeof prop === 'string' && isNonWritableIntrinsic(prop)) {
						return Reflect.defineProperty(target, prop, desc);
					}
					const own = Reflect.getOwnPropertyDescriptor(target, prop);
					const isSyntheticSelf =
						prop === 'globalThis' || prop === 'self' || prop === 'window';
					const isSyntheticIntrinsic =
						typeof prop === 'string' &&
						!deletedIntrinsics.has(prop) &&
						Object.prototype.hasOwnProperty.call(intrinsics, prop);
					if (own === undefined && (isSyntheticSelf || isSyntheticIntrinsic)) {
						// OrdinarySetWithOwnDescriptor sees the synthetic descriptor returned by
						// getOwnPropertyDescriptor and forwards a partial `{ value }` descriptor
						// to [[DefineOwnProperty]]. Without merging the synthetic defaults here,
						// backing[prop] would be created with writable/enumerable/configurable
						// all defaulted to false, causing the next assignment to fail with
						// "'set' on proxy: trap returned falsish".
						const baseValue = isSyntheticSelf
							? compartmentGlobal
							: intrinsics[prop as string];
						const isAccessor = 'get' in desc || 'set' in desc;
						const fullDesc: PropertyDescriptor = isAccessor
							? {
									get: desc.get,
									set: desc.set,
									enumerable: desc.enumerable ?? false,
									configurable: desc.configurable ?? true,
								}
							: {
									value: 'value' in desc ? desc.value : baseValue,
									writable: desc.writable ?? true,
									enumerable: desc.enumerable ?? false,
									configurable: desc.configurable ?? true,
								};
						return Reflect.defineProperty(target, prop, fullDesc);
					}
					const ok = Reflect.defineProperty(target, prop, desc);
					if (ok && typeof prop === 'string') {
						deletedIntrinsics.delete(prop);
					}
					return ok;
				},
				set(target, prop, value) {
					if (typeof prop === 'string' && isNonWritableIntrinsic(prop)) {
						return false;
					}
					return Reflect.set(target, prop, value, compartmentGlobal);
				},
				deleteProperty(target, prop) {
					if (typeof prop === 'string' && isNonWritableIntrinsic(prop)) {
						return false;
					}
					if (
						typeof prop === 'string' &&
						Object.prototype.hasOwnProperty.call(intrinsics, prop)
					) {
						deletedIntrinsics.add(prop);
					}
					return Reflect.deleteProperty(target, prop);
				},
			});

	// Separate lexical `with` proxy so bare identifier lookups stay captured
	// inside the compartment while `'X' in globalThis` remains accurate.
	const withScopeProxy: Record<string, unknown> = new Proxy(backing, {
		has(_target, prop) {
			if (prop === Symbol.unscopables) return false;
			if (prop === 'eval' && enteringCompartment) {
				enteringCompartment = false;
				return false;
			}
			return true;
		},
		get(target, prop) {
			if (prop === '__vdom_lex__') {
				return lexicalEnv;
			}
			if (prop === '__vdom_this__') {
				return resolveCompartmentThis;
			}
			if (prop === 'eval' && enteringCompartment) {
				enteringCompartment = false;
				return eval;
			}
			if (prop === '__stomp_eval_src__' && pendingEvalPayload !== null) {
				const src = pendingEvalPayload;
				pendingEvalPayload = null;
				return src;
			}
			if (typeof prop === 'string' && prop in lexicalEnv) {
				return lexicalEnv[prop];
			}
			if (useDirectGlobal) {
				return prop in target ? target[prop as string] : undefined;
			}
			if (prop in target) {
				return Reflect.get(target, prop, compartmentGlobal);
			}
			if (prop === 'globalThis' || prop === 'self' || prop === 'window') {
				return compartmentGlobal;
			}
			if (
				typeof prop === 'string' &&
				!deletedIntrinsics.has(prop) &&
				Object.prototype.hasOwnProperty.call(intrinsics, prop)
			) {
				return intrinsics[prop];
			}
			return undefined;
		},
		set(target, prop, value) {
			if (typeof prop === 'string' && prop in lexicalEnv) {
				lexicalEnv[prop] = value;
				return true;
			}
			if (typeof prop === 'string' && isNonWritableIntrinsic(prop)) {
				return false;
			}
			return Reflect.set(target, prop, value, compartmentGlobal);
		},
		deleteProperty(target, prop) {
			if (typeof prop === 'string' && prop in lexicalEnv) {
				return false;
			}
			if (typeof prop === 'string' && isNonWritableIntrinsic(prop)) {
				return false;
			}
			if (
				!useDirectGlobal &&
				typeof prop === 'string' &&
				Object.prototype.hasOwnProperty.call(intrinsics, prop)
			) {
				deletedIntrinsics.add(prop);
			}
			return Reflect.deleteProperty(target, prop);
		},
	});

	return {
		mode: 'compartment',
		globalObject: compartmentGlobal,
		TypeErrorCtor: TypeError,
		SyntaxErrorCtor: SyntaxError,
		compileRaw(code: string, filename?: string, prelowered?: boolean): unknown {
			if (prelowered) {
				// Pre-lowered by Estrogen (`__vdom_env__.<name>`): zero `with(Proxy)`
				// and zero direct `eval` so V8 Maglev/TurboFan JITs natively.
				const fn = new Function(
					'__vdom_env__',
					'window',
					'self',
					'globalThis',
					appendSourceUrl(code, filename),
				);
				PRELOWERED_COMPARTMENT_FNS.add(fn);
				return fn;
			}
			const strict = !allowSloppyScripts;
			const preloweredFn = tryCompilePrelowered(code, !strict, filename);
			if (preloweredFn) {
				return preloweredFn;
			}
			const normalized = fastRewriteTypeofDocumentAll(code);
			const transformed = transformClassicCompartmentScript(
				normalized,
				!strict,
			);
			let runner: (scope: Record<string, unknown>) => unknown;
			try {
				runner = buildCompartmentRunner(transformed, strict, filename);
			} catch (err) {
				if (strict && isStrictOnlySyntaxError(err)) {
					return buildCompartmentRunner(
						transformClassicCompartmentScript(normalized, true),
						false,
						filename,
					);
				}
				throw err;
			}
			if (strict) {
				COMPARTMENT_FALLBACK_META.set(runner, {
					rawCode: normalized,
					filename,
				});
			}
			return runner;
		},
		runCompiled(compiled: unknown): unknown {
			if (PRELOWERED_COMPARTMENT_3ARG_FNS.has(compiled as object)) {
				return runPrelowered3Arg(compiled as object);
			}
			if (PRELOWERED_COMPARTMENT_FNS.has(compiled as object)) {
				return runWithSanitizer(() =>
					(
						compiled as (
							s: Record<string, unknown>,
							win: Record<string, unknown>,
							selfRef: Record<string, unknown>,
							globalRef: Record<string, unknown>,
						) => unknown
					).call(
						compartmentGlobal,
						compartmentGlobal,
						compartmentGlobal,
						compartmentGlobal,
						compartmentGlobal,
					),
				);
			}
			const fn = compiled as (s: Record<string, unknown>) => unknown;
			const meta = COMPARTMENT_FALLBACK_META.get(compiled as object);
			const activeFn = meta?.sloppyRunner ?? fn;
			try {
				return runCompartmentRunner(activeFn);
			} catch (err) {
				if (meta && !meta.sloppyRunner && isStrictOnlySyntaxError(err)) {
					const sloppyFn = buildCompartmentRunner(
						transformClassicCompartmentScript(meta.rawCode, true),
						false,
						meta.filename,
					);
					meta.sloppyRunner = sloppyFn;
					return runCompartmentRunner(sloppyFn);
				}
				throw err;
			}
		},
		evalRaw(code: string, filename?: string, prelowered?: boolean): unknown {
			if (prelowered) {
				const runner = new Function(
					'__vdom_env__',
					'window',
					'self',
					'globalThis',
					appendSourceUrl(code, filename),
				) as (
					scope: Record<string, unknown>,
					win: Record<string, unknown>,
					selfRef: Record<string, unknown>,
					globalRef: Record<string, unknown>,
				) => unknown;
				return runWithSanitizer(() =>
					runner.call(
						compartmentGlobal,
						compartmentGlobal,
						compartmentGlobal,
						compartmentGlobal,
						compartmentGlobal,
					),
				);
			}
			// Run inside `with (__scope__)` + strict IIFE so global reads/writes hit
			// the compartment proxy and sloppy `this` never leaks host `globalThis`.
			return runCompartment(code, !allowSloppyScripts, filename);
		},
		createWrappedFunction(invoke, name, length) {
			const wrapped = (...args: BoundaryValue[]): BoundaryValue =>
				invoke(args) as BoundaryValue;
			try {
				Object.defineProperty(wrapped, 'name', {
					value: name,
					configurable: true,
				});
				Object.defineProperty(wrapped, 'length', {
					value: length,
					configurable: true,
				});
			} catch {
				// Non-critical metadata definition failure.
			}
			return wrapped;
		},
		installEnvironment(env, consoleHook, onLocalStorageChange) {
			const bridge = createEnvironmentBridge(
				env,
				consoleHook,
				onLocalStorageChange,
			);
			const installerFactory = new Function(
				'__scope__',
				`with (__scope__) { return ${REALM_ENV_INSTALLER_SOURCE}; }`,
			) as (
				scope: Record<string, unknown>,
			) => (b: Record<string, unknown>) => StorageEventDispatcher;
			return installerFactory(withScopeProxy)(bridge);
		},
		freezeIntrinsics() {
			// Avoid freezing shared host intrinsics in compartment mode.
		},
		dispose() {
			getCompartmentStackSanitizers().delete(compartmentGlobal);
			compartmentFnCache.clear();
			compartmentFnCacheBytes = 0;
			try {
				if (Function.prototype.toString !== ORIGINAL_FUNCTION_TO_STRING) {
					Function.prototype.toString = ORIGINAL_FUNCTION_TO_STRING;
				}
			} catch {
				// Ignore if Function.prototype.toString was made non-writable.
			}
			try {
				if (JSON.parse !== ORIGINAL_JSON_PARSE) {
					JSON.parse = ORIGINAL_JSON_PARSE;
				}
			} catch {
				// Ignore if JSON.parse was made non-writable.
			}
			try {
				if (JSON.stringify !== ORIGINAL_JSON_STRINGIFY) {
					JSON.stringify = ORIGINAL_JSON_STRINGIFY;
				}
			} catch {
				// Ignore if JSON.stringify was made non-writable.
			}
			try {
				if (Map.prototype.has !== ORIGINAL_MAP_HAS) {
					Map.prototype.has = ORIGINAL_MAP_HAS;
				}
			} catch {
				// Ignore if Map.prototype.has was made non-writable.
			}
			try {
				if (Array.prototype.push !== ORIGINAL_ARRAY_PUSH) {
					Array.prototype.push = ORIGINAL_ARRAY_PUSH;
				}
			} catch {
				// Ignore if Array.prototype.push was made non-writable.
			}
			try {
				if (Promise.prototype.then !== ORIGINAL_PROMISE_THEN) {
					Promise.prototype.then = ORIGINAL_PROMISE_THEN;
				}
			} catch {
				// Ignore if Promise.prototype.then was made non-writable.
			}
			for (const key of Reflect.ownKeys(backing)) {
				try {
					delete backing[key as string];
				} catch {
					// Ignore non-configurable properties.
				}
			}
			for (const key of Reflect.ownKeys(lexicalEnv)) {
				try {
					delete lexicalEnv[key as string];
				} catch {
					// Ignore non-configurable properties.
				}
			}
		},
	};
}

function isIdentChar(code: number): boolean {
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		(code >= 48 && code <= 57) ||
		code === 95 ||
		code === 36
	);
}

function skipWsAndComments(src: string, i: number): number {
	const len = src.length;
	while (i < len) {
		const c = src.charCodeAt(i);
		if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) {
			i++;
			continue;
		}
		if (c === 47 && i + 1 < len) {
			const n = src.charCodeAt(i + 1);
			if (n === 47) {
				i += 2;
				while (
					i < len &&
					src.charCodeAt(i) !== 10 &&
					src.charCodeAt(i) !== 13
				) {
					i++;
				}
				continue;
			}
			if (n === 42) {
				i += 2;
				while (
					i + 1 < len &&
					!(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)
				) {
					i++;
				}
				i += 2;
				continue;
			}
		}
		break;
	}
	return i;
}

function skipQuoted(src: string, i: number): number {
	const len = src.length;
	const q = src.charCodeAt(i);
	i++;
	while (i < len) {
		const c = src.charCodeAt(i);
		if (c === 92) {
			i += 2;
			continue;
		}
		if (q === 96 && c === 36 && i + 1 < len && src.charCodeAt(i + 1) === 123) {
			i += 2;
			let depth = 1;
			while (i < len && depth > 0) {
				const tc = src.charCodeAt(i);
				if (tc === 39 || tc === 34 || tc === 96) {
					i = skipQuoted(src, i);
					continue;
				}
				if (
					tc === 47 &&
					i + 1 < len &&
					(src.charCodeAt(i + 1) === 47 || src.charCodeAt(i + 1) === 42)
				) {
					i = skipWsAndComments(src, i);
					continue;
				}
				if (tc === 123) depth++;
				else if (tc === 125) depth--;
				i++;
			}
			continue;
		}
		if (c === q) return i + 1;
		i++;
	}
	return len;
}

function readIdentAt(
	src: string,
	i: number,
): { name: string; next: number } | null {
	const c = src.charCodeAt(i);
	if (!(
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		c === 95 ||
		c === 36
	)) {
		return null;
	}
	let j = i + 1;
	while (j < src.length && isIdentChar(src.charCodeAt(j))) j++;
	return { name: src.slice(i, j), next: j };
}

function skipInitializerExpr(src: string, i: number): number {
	const len = src.length;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	while (i < len) {
		const c = src.charCodeAt(i);
		if (c === 39 || c === 34 || c === 96) {
			i = skipQuoted(src, i);
			continue;
		}
		if (
			c === 47 &&
			i + 1 < len &&
			(src.charCodeAt(i + 1) === 47 || src.charCodeAt(i + 1) === 42)
		) {
			i = skipWsAndComments(src, i);
			continue;
		}
		if (c === 40) paren++;
		else if (c === 41) {
			if (paren === 0) return i;
			paren--;
		} else if (c === 91) bracket++;
		else if (c === 93) {
			if (bracket === 0) return i;
			bracket--;
		} else if (c === 123) brace++;
		else if (c === 125) {
			if (brace === 0) return i;
			brace--;
		} else if (paren === 0 && bracket === 0 && brace === 0) {
			if (c === 44 || c === 59) return i;
			if (c === 10 || c === 13) {
				const afterNl = skipWsAndComments(src, i + 1);
				if (afterNl >= len) return i;
				const nc = src.charCodeAt(afterNl);
				const kw = readIdentAt(src, afterNl);
				if (
					kw &&
					(kw.name === 'export' ||
						kw.name === 'import' ||
						kw.name === 'const' ||
						kw.name === 'let' ||
						kw.name === 'var' ||
						kw.name === 'function' ||
						kw.name === 'class' ||
						kw.name === 'return' ||
						kw.name === 'if' ||
						kw.name === 'for' ||
						kw.name === 'while' ||
						kw.name === 'throw' ||
						kw.name === 'try')
				) {
					return i;
				}
				if (nc === 125) return i;
			}
		}
		i++;
	}
	return len;
}

function parseBindingPatternNames(
	src: string,
	i: number,
	out: string[],
): number {
	const len = src.length;
	i = skipWsAndComments(src, i);
	if (i >= len) return i;
	const ch = src.charCodeAt(i);
	if (ch === 123) {
		// Object destructuring: `{ a, b: c, d = 1, [k]: v, ...rest }`
		i++;
		while (i < len) {
			i = skipWsAndComments(src, i);
			if (i >= len) break;
			if (src.charCodeAt(i) === 125) return i + 1;
			if (src.startsWith('...', i)) {
				i = parseBindingPatternNames(src, i + 3, out);
				i = skipWsAndComments(src, i);
				if (src.charCodeAt(i) === 44) i++;
				continue;
			}
			let keyIdent: string | null = null;
			if (src.charCodeAt(i) === 91) {
				let depth = 1;
				i++;
				while (i < len && depth > 0) {
					const tc = src.charCodeAt(i);
					if (tc === 39 || tc === 34 || tc === 96) {
						i = skipQuoted(src, i);
						continue;
					}
					if (tc === 91) depth++;
					else if (tc === 93) depth--;
					i++;
				}
			} else if (src.charCodeAt(i) === 39 || src.charCodeAt(i) === 34) {
				i = skipQuoted(src, i);
			} else {
				const id = readIdentAt(src, i);
				if (id) {
					keyIdent = id.name;
					i = id.next;
				} else {
					while (
						i < len &&
						src.charCodeAt(i) !== 58 &&
						src.charCodeAt(i) !== 44 &&
						src.charCodeAt(i) !== 125
					) {
						i++;
					}
				}
			}
			i = skipWsAndComments(src, i);
			if (src.charCodeAt(i) === 58) {
				i = parseBindingPatternNames(src, i + 1, out);
			} else if (keyIdent) {
				out.push(keyIdent);
			}
			i = skipWsAndComments(src, i);
			if (
				src.charCodeAt(i) === 61 &&
				src.charCodeAt(i + 1) !== 61 &&
				src.charCodeAt(i + 1) !== 62
			) {
				i = skipInitializerExpr(src, i + 1);
			}
			i = skipWsAndComments(src, i);
			if (src.charCodeAt(i) === 44) i++;
		}
		return i;
	}
	if (ch === 91) {
		// Array destructuring: `[a, , b = 1, ...rest]`
		i++;
		while (i < len) {
			i = skipWsAndComments(src, i);
			if (i >= len) break;
			if (src.charCodeAt(i) === 93) return i + 1;
			if (src.charCodeAt(i) === 44) {
				i++;
				continue;
			}
			if (src.startsWith('...', i)) {
				i = parseBindingPatternNames(src, i + 3, out);
			} else {
				i = parseBindingPatternNames(src, i, out);
			}
			i = skipWsAndComments(src, i);
			if (
				src.charCodeAt(i) === 61 &&
				src.charCodeAt(i + 1) !== 61 &&
				src.charCodeAt(i + 1) !== 62
			) {
				i = skipInitializerExpr(src, i + 1);
			}
			i = skipWsAndComments(src, i);
			if (src.charCodeAt(i) === 44) i++;
		}
		return i;
	}
	const id = readIdentAt(src, i);
	if (id) {
		out.push(id.name);
		return id.next;
	}
	return i;
}

function extractExportedDeclNames(
	src: string,
	startAfterKind: number,
): string[] {
	const names: string[] = [];
	let i = startAfterKind;
	const len = src.length;
	while (i < len) {
		i = parseBindingPatternNames(src, i, names);
		i = skipWsAndComments(src, i);
		if (i >= len || src.charCodeAt(i) === 59) break;
		if (
			src.charCodeAt(i) === 61 &&
			src.charCodeAt(i + 1) !== 61 &&
			src.charCodeAt(i + 1) !== 62
		) {
			i = skipInitializerExpr(src, i + 1);
		}
		i = skipWsAndComments(src, i);
		if (src.charCodeAt(i) === 44) {
			i++;
			continue;
		}
		break;
	}
	return names;
}

interface ParsedReexport {
	specifier: string;
	kind: 'named' | 'all' | 'namespace';
	bindings?: Array<{ imported: string; exported: string }>;
	namespaceName?: string;
}

const EXPORT_KW_RE = /\bexport\b/;

const EXPORT_AS_RE = /\s+as\s+/;

function parseExportBinding(trimmed: string): [string, string] {
	const asIdx = trimmed.indexOf('as');
	if (asIdx < 0) return [trimmed, trimmed];
	if (
		asIdx > 0 &&
		asIdx + 2 < trimmed.length &&
		(trimmed.charCodeAt(asIdx - 1) === 32 ||
			trimmed.charCodeAt(asIdx - 1) === 9 ||
			trimmed.charCodeAt(asIdx - 1) === 10 ||
			trimmed.charCodeAt(asIdx - 1) === 13) &&
		(trimmed.charCodeAt(asIdx + 2) === 32 ||
			trimmed.charCodeAt(asIdx + 2) === 9 ||
			trimmed.charCodeAt(asIdx + 2) === 10 ||
			trimmed.charCodeAt(asIdx + 2) === 13)
	) {
		if (trimmed.indexOf('as', asIdx + 2) === -1) {
			return [trimmed.slice(0, asIdx).trim(), trimmed.slice(asIdx + 2).trim()];
		}
		const m = EXPORT_AS_RE.exec(trimmed);
		if (!m) return [trimmed, trimmed];
		return [
			trimmed.slice(0, m.index).trim(),
			trimmed.slice(m.index + m[0].length).trim(),
		];
	}
	const m = EXPORT_AS_RE.exec(trimmed);
	if (!m) return [trimmed, trimmed];
	return [
		trimmed.slice(0, m.index).trim(),
		trimmed.slice(m.index + m[0].length).trim(),
	];
}

function parseModuleExports(source: string): {
	code: string;
	reexports: ParsedReexport[];
} {
	if (!EXPORT_KW_RE.test(source)) {
		return {
			code: `(function(__stomp_exports__) {\n'use strict';\n${source}\n\nreturn __stomp_exports__;\n})(Object.create(null))`,
			reexports: [],
		};
	}
	const exportedNames: Array<{ local: string; exported: string }> = [];
	const reexports: ParsedReexport[] = [];
	let body = source;

	if (body.includes('from')) {
		if (body.indexOf('*') !== -1) {
			// `export * as ns from './b.js'`
			body = body.replace(
				/(^|[\n;])\s*export\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"]+)\3\s*;?/g,
				(_m, lead: string, ns: string, _q: string, spec: string) => {
					const idx = reexports.length;
					reexports.push({
						specifier: spec,
						kind: 'namespace',
						namespaceName: ns,
					});
					return `${lead}__stomp_exports__[${quoteJsonStr(ns)}] = __stomp_reexports__[${idx}];`;
				},
			);

			// `export * from './b.js'`
			body = body.replace(
				/(^|[\n;])\s*export\s*\*\s*from\s*(['"])([^'"]+)\2\s*;?/g,
				(_m, lead: string, _q: string, spec: string) => {
					const idx = reexports.length;
					reexports.push({ specifier: spec, kind: 'all' });
					return `${lead}{const __m = __stomp_reexports__[${idx}]; for (const __k in __m) { if (__k !== 'default' && Object.prototype.hasOwnProperty.call(__m, __k)) __stomp_exports__[__k] = __m[__k]; }}`;
				},
			);
		}

		// `export { a, b as c } from './b.js'`
		body = body.replace(
			/(^|[\n;])\s*export\s*\{([^}]+)\}\s*from\s*(['"])([^'"]+)\3\s*;?/g,
			(_m, lead: string, specList: string, _q: string, spec: string) => {
				const bindings: Array<{ imported: string; exported: string }> = [];
				let pos = 0;
				const len = specList.length;
				while (pos <= len) {
					const comma = specList.indexOf(',', pos);
					const end = comma === -1 ? len : comma;
					const trimmed = specList.slice(pos, end).trim();
					if (trimmed) {
						const [imported, exported] = parseExportBinding(trimmed);
						bindings.push({ imported, exported });
					}
					if (comma === -1) break;
					pos = comma + 1;
				}
				const idx = reexports.length;
				reexports.push({ specifier: spec, kind: 'named', bindings });
				let stmts = '';
				for (let i = 0; i < bindings.length; i++) {
					const b = bindings[i];
					const expName = b.exported;
					const impName = b.imported;
					let expQuoted: string | null = null;
					for (let j = 0; j < expName.length; j++) {
						const ch = expName.charCodeAt(j);
						if (ch === 34 || ch === 92 || ch < 32) {
							expQuoted = JSON.stringify(expName);
							break;
						}
					}
					let impQuoted: string | null = null;
					for (let j = 0; j < impName.length; j++) {
						const ch = impName.charCodeAt(j);
						if (ch === 34 || ch === 92 || ch < 32) {
							impQuoted = JSON.stringify(impName);
							break;
						}
					}
					if (i > 0) stmts += ' ';
					stmts += `__stomp_exports__[${expQuoted ?? `"${expName}"`}] = __stomp_reexports__[${idx}][${impQuoted ?? `"${impName}"`}];`;
				}
				return `${lead}${stmts}`;
			},
		);
	}

	// `export default ...`
	if (body.indexOf('default') !== -1) {
		body = body.replace(
			/(^|[\n;])\s*export\s+default\s+/g,
			(_m, lead: string) => `${lead}__stomp_exports__.default = `,
		);
	}

	// `export async function name` / `export function name`
	if (body.indexOf('function') !== -1) {
		body = body.replace(
			/(^|[\n;])\s*export\s+(async\s+)?function(\s*\*)?\s+([A-Za-z_$][\w$]*)/g,
			(
				_m,
				lead: string,
				asyncKw: string | undefined,
				star: string | undefined,
				name: string,
			) => {
				exportedNames.push({ local: name, exported: name });
				return `${lead}${asyncKw ?? ''}function${star ?? ''} ${name}`;
			},
		);
	}

	// `export class Name`
	if (body.indexOf('class') !== -1) {
		body = body.replace(
			/(^|[\n;])\s*export\s+class\s+([A-Za-z_$][\w$]*)/g,
			(_m, lead: string, name: string) => {
				exportedNames.push({ local: name, exported: name });
				return `${lead}class ${name}`;
			},
		);
	}

	// `export const|let|var ...` (supports multi-declarator and destructuring)
	body = body.replace(
		/(^|[\n;])\s*export\s+(const|let|var)(?=[\s{[])/g,
		(match, lead: string, kind: string, offset: number, full: string) => {
			const afterKind = offset + match.length;
			for (const name of extractExportedDeclNames(full, afterKind)) {
				exportedNames.push({ local: name, exported: name });
			}
			return `${lead}${kind}`;
		},
	);

	// `export { a, b as c }` (local exports only; re-exports already handled above)
	if (body.indexOf('{') !== -1) {
		body = body.replace(
			/(^|[\n;])\s*export\s*\{([^}]+)\}(?!\s*from\b)\s*;?/g,
			(_m, lead: string, specList: string) => {
				let pos = 0;
				const len = specList.length;
				while (pos <= len) {
					const comma = specList.indexOf(',', pos);
					const end = comma === -1 ? len : comma;
					const trimmed = specList.slice(pos, end).trim();
					if (trimmed) {
						const [local, exported] = parseExportBinding(trimmed);
						exportedNames.push({ local, exported });
					}
					if (comma === -1) break;
					pos = comma + 1;
				}
				return lead;
			},
		);
	}

	let assignments = '';
	for (let i = 0; i < exportedNames.length; i++) {
		const { local, exported } = exportedNames[i];
		if (i > 0) assignments += '\n';
		assignments += `__stomp_exports__[${quoteJsonStr(exported)}] = ${local};`;
	}

	if (reexports.length > 0) {
		return {
			code: `(function(__stomp_exports__, __stomp_reexports__) {\n'use strict';\n${body}\n${assignments}\nreturn __stomp_exports__;\n})`,
			reexports,
		};
	}

	return {
		code: `(function(__stomp_exports__) {\n'use strict';\n${body}\n${assignments}\nreturn __stomp_exports__;\n})(Object.create(null))`,
		reexports,
	};
}

let nextRealmSeq = 1;

const SCRIPT_REWRITER_CTX: StompRewriterContext = { type: 'script' };

// Live StompRealm instances grouped by origin for cross-realm StorageEvent sync.
// Every realm unregisters itself in dispose() so empty origin buckets are deleted.
const ORIGIN_REALMS = new Map<string, Set<StompRealm>>();

/**
 * Full TC39 ShadowRealm-compliant execution primitive with virtualized host
 * environment, strict callable boundary, content-hash compile cache, and
 * deterministic `dispose()`.
 */
export class StompRealm {
	readonly id: string;
	readonly environment: RealmEnvironment;

	readonly #backend: RealmBackend;
	readonly #membrane: CallableMembrane;
	readonly #rewriter?: StompRewriter;
	readonly #moduleLoader?: StompModuleLoader;
	readonly #maxCacheEntries: number;
	readonly #hasCsp: boolean;
	readonly #evalFilename: string;
	readonly #compileRaw?: (
		code: string,
		filename?: string,
		prelowered?: boolean,
	) => unknown;
	readonly #runCompiled?: (compiled: unknown) => unknown;
	readonly #registeredOrigin: string;
	#dispatchStorageEvent: StorageEventDispatcher | null = null;
	readonly #compileCache = new Map<
		string,
		{
			sourceText: string;
			code: string;
			prelowered: boolean;
			reexports?: ParsedReexport[];
			compiled?: unknown;
			bytes: number;
		}
	>();
	readonly #compileCacheBySource = new Map<
		string,
		{
			key: string;
			type: StompRewriterContext['type'];
			specifier: string | undefined;
			entry: {
				sourceText: string;
				code: string;
				prelowered: boolean;
				reexports?: ParsedReexport[];
				compiled?: unknown;
				bytes: number;
			};
		}
	>();
	#compileCacheBytes = 0;
	static readonly #COMPILE_CACHE_MAX_ENTRY_BYTES = 256 * 1024;
	static readonly #COMPILE_CACHE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
	// L1 direct-string fast-path cache for short scripts (<= 4 KiB): skips
	// hashContent() and wrapper object allocation on repeat evaluate() calls.
	readonly #l1EvalCache = new Map<string, unknown>();
	readonly #moduleCache = new Map<string, Promise<Record<string, unknown>>>();

	#disposed = false;
	#evaluations = 0;
	#imports = 0;
	#cacheHits = 0;
	#cacheMisses = 0;

	constructor(options: StompRealmOptions | null = {}) {
		const opts = options ?? {};
		this.id = opts.id ?? `stomp-realm-${nextRealmSeq++}`;
		this.environment = new RealmEnvironment(opts);
		this.#rewriter = opts.rewriter;
		this.#moduleLoader = opts.moduleLoader;
		this.#maxCacheEntries = opts.maxCacheEntries ?? 256;
		this.#hasCsp = opts.csp !== undefined;
		this.#evalFilename = `${this.id}:eval.js`;
		this.#registeredOrigin = this.environment.origin;

		this.#backend = createRealmBackend(
			opts.isolationMode ?? 'auto',
			undefined,
			opts.allowSloppyScripts === true,
			opts.prelowerCompartment ?? true,
			opts.evalTimeoutMs,
		);
		this.#compileRaw = this.#backend.compileRaw;
		this.#runCompiled = this.#backend.runCompiled;

		if (opts.exposeEnvironment !== false) {
			const dispatcher = this.#backend.installEnvironment(
				this.environment,
				opts.consoleHook,
				(key, oldValue, newValue, url) => {
					this.#broadcastStorageEvent(key, oldValue, newValue, url);
					opts.onLocalStorageChange?.(key, oldValue, newValue, url);
				},
			);
			if (typeof dispatcher === 'function') {
				this.#dispatchStorageEvent = dispatcher;
			}
		}
		if (opts.freezeIntrinsics) {
			this.#backend.freezeIntrinsics();
		}

		let siblings = ORIGIN_REALMS.get(this.#registeredOrigin);
		if (!siblings) {
			siblings = new Set();
			ORIGIN_REALMS.set(this.#registeredOrigin, siblings);
		}
		siblings.add(this);

		const hostAdapter = createHostMembraneAdapter('host');
		const rawDomException = this.#backend.globalObject.DOMException;
		const realmAdapter: MembraneRealmAdapter = {
			id: this.id,
			TypeErrorCtor: this.#backend.TypeErrorCtor,
			DOMExceptionCtor:
				typeof rawDomException === 'function'
					? (rawDomException as typeof DOMException)
					: typeof DOMException === 'function'
						? DOMException
						: undefined,
			createWrappedFunction: (invoke, name, length) =>
				this.#backend.createWrappedFunction(invoke, name, length),
		};

		this.#membrane = new CallableMembrane(
			hostAdapter,
			realmAdapter,
			opts.debugHook,
		);
	}

	get disposed(): boolean {
		return this.#disposed;
	}

	/**
	 * TC39 ShadowRealm.prototype.evaluate(sourceText).
	 * Evaluates `sourceText` inside the isolated realm and returns a primitive
	 * or wrapped callable function.
	 */
	evaluate(sourceText: string): BoundaryValue {
		if (this.#disposed) {
			throw new TypeError(`StompRealm "${this.id}" has been disposed`);
		}
		if (typeof sourceText !== 'string') {
			throw new TypeError(
				'StompRealm.prototype.evaluate requires a string argument',
			);
		}

		if (
			this.#hasCsp &&
			!this.environment.checkCSP({
				directive: 'script-src',
				text: sourceText,
			})
		) {
			throw new TypeError(
				`Blocked by virtual CSP (script-src) in StompRealm "${this.id}"`,
			);
		}

		const runCompiled = this.#runCompiled;
		// L1 direct-string fast-path for repeated short scripts (<= 4 KiB).
		if (sourceText.length <= 4096 && runCompiled !== undefined) {
			const l1Compiled = this.#l1EvalCache.get(sourceText);
			if (l1Compiled !== undefined) {
				this.#evaluations++;
				this.#cacheHits++;
				let fastRes: unknown;
				try {
					fastRes = runCompiled(l1Compiled);
				} catch (thrown) {
					throw this.#membrane.toHostError(thrown);
				}
				if (
					fastRes === null ||
					(typeof fastRes !== 'object' && typeof fastRes !== 'function')
				) {
					return fastRes as BoundaryValue;
				}
				return this.#membrane.wrapForHost(fastRes);
			}
		}

		this.#evaluations++;
		const compileRaw = this.#compileRaw;
		if (
			!this.#rewriter &&
			sourceText.length <= 4096 &&
			compileRaw !== undefined &&
			runCompiled !== undefined
		) {
			// Short unrewritten script L1 miss: skip hashContent() and L2 compileCache.
			this.#cacheMisses++;
			let compiled: unknown;
			try {
				compiled = compileRaw(sourceText, this.#evalFilename, false);
			} catch (thrown) {
				if (this.#isRealmSyntaxError(thrown)) {
					const msg =
						thrown &&
						typeof (thrown as { message?: unknown }).message === 'string'
							? (thrown as { message: string }).message
							: 'SyntaxError';
					// eslint-disable-next-line preserve-caught-error -- ShadowRealm boundary forbids leaking cross-realm error objects via cause
					throw new SyntaxError(msg);
				}
				throw this.#membrane.toHostError(thrown);
			}
			if (this.#l1EvalCache.size >= this.#maxCacheEntries) {
				let drop = Math.max(1, this.#maxCacheEntries >> 3);
				for (const oldest of this.#l1EvalCache.keys()) {
					this.#l1EvalCache.delete(oldest);
					if (--drop === 0) break;
				}
			}
			this.#l1EvalCache.set(sourceText, compiled);
			let fastRes: unknown;
			try {
				fastRes = runCompiled(compiled);
			} catch (thrown) {
				throw this.#membrane.toHostError(thrown);
			}
			if (
				fastRes === null ||
				(typeof fastRes !== 'object' && typeof fastRes !== 'function')
			) {
				return fastRes as BoundaryValue;
			}
			return this.#membrane.wrapForHost(fastRes);
		}

		const entry = this.#prepareSource(sourceText, SCRIPT_REWRITER_CTX);

		let rawResult: unknown;
		if (compileRaw !== undefined && runCompiled !== undefined) {
			// Separate parse-time compilation from execution so only parse errors
			// map to host SyntaxError; runtime SyntaxError throws become host TypeError
			// per TC39 ShadowRealm PerformShadowRealmEval.
			if (entry.compiled === undefined) {
				try {
					entry.compiled = compileRaw(
						entry.code,
						this.#evalFilename,
						entry.prelowered,
					);
				} catch (thrown) {
					if (this.#isRealmSyntaxError(thrown)) {
						const msg =
							thrown &&
							typeof (thrown as { message?: unknown }).message === 'string'
								? (thrown as { message: string }).message
								: 'SyntaxError';
						// eslint-disable-next-line preserve-caught-error -- ShadowRealm boundary forbids leaking cross-realm error objects via cause
						throw new SyntaxError(msg);
					}
					throw this.#membrane.toHostError(thrown);
				}
			}
			if (sourceText.length <= 4096) {
				if (this.#l1EvalCache.size >= this.#maxCacheEntries) {
					let drop = Math.max(1, this.#maxCacheEntries >> 3);
					for (const oldest of this.#l1EvalCache.keys()) {
						this.#l1EvalCache.delete(oldest);
						if (--drop === 0) break;
					}
				}
				this.#l1EvalCache.set(sourceText, entry.compiled);
			}
			try {
				rawResult = runCompiled(entry.compiled);
			} catch (thrown) {
				throw this.#membrane.toHostError(thrown);
			}
		} else {
			try {
				rawResult = this.#backend.evalRaw(
					entry.code,
					this.#evalFilename,
					entry.prelowered,
				);
			} catch (thrown) {
				throw this.#membrane.toHostError(thrown);
			}
		}

		if (
			rawResult === null ||
			(typeof rawResult !== 'object' && typeof rawResult !== 'function')
		) {
			return rawResult as BoundaryValue;
		}
		return this.#membrane.wrapForHost(rawResult);
	}

	/**
	 * TC39 ShadowRealm.prototype.importValue(specifier, bindingName).
	 * Always returns a host Promise resolving to a primitive or wrapped callable.
	 */
	async importValue(
		specifier: string,
		bindingName: string,
	): Promise<BoundaryValue> {
		if (this.#disposed) {
			throw new TypeError(`StompRealm "${this.id}" has been disposed`);
		}
		const spec = String(specifier);
		const binding = String(bindingName);
		this.#imports++;

		const exportsRecord = await this.#getModuleRecord(spec);
		if (this.#disposed) {
			throw new TypeError(`StompRealm "${this.id}" has been disposed`);
		}

		if (!Object.prototype.hasOwnProperty.call(exportsRecord, binding)) {
			throw new TypeError(
				`Module "${spec}" does not export binding "${binding}"`,
			);
		}

		return this.#membrane.wrapForHost(exportsRecord[binding]);
	}

	/** Returns live stats for CDP Runtime inspection and cache telemetry. */
	stats(): StompRealmStats {
		return {
			id: this.id,
			disposed: this.#disposed,
			isolationMode: this.#backend.mode,
			origin: this.environment.origin,
			evaluations: this.#evaluations,
			imports: this.#imports,
			cacheHits: this.#cacheHits,
			cacheMisses: this.#cacheMisses,
			cacheSize: this.#compileCache.size,
			l1CacheSize: this.#l1EvalCache.size,
			environment: this.environment.stats(),
		};
	}

	/**
	 * Direct reference to the realm's backing global object for trusted host
	 * runtimes (e.g. VdomWorkerRuntime, ResumableRuntime heap suspension).
	 */
	get globalThis(): Record<string, unknown> {
		return this.#backend.globalObject;
	}

	/**
	 * Installs host-provided globals onto the realm's global object.
	 * Only callable by trusted host code holding the StompRealm instance
	 * (for example, VdomWorkerRuntime binding a VirtualDocument).
	 */
	installGlobals(
		installer:
			| Record<string, unknown>
			| ((globalObject: Record<string, unknown>) => void),
	): void {
		if (this.#disposed) {
			throw new TypeError(`StompRealm "${this.id}" has been disposed`);
		}
		const target = this.#backend.globalObject;
		if (typeof installer === 'function') {
			installer(target);
			return;
		}
		for (const key in installer) {
			if (!Object.prototype.hasOwnProperty.call(installer, key)) continue;
			const value = installer[key];
			try {
				Object.defineProperty(target, key, {
					value,
					writable: true,
					configurable: true,
					enumerable: true,
				});
			} catch {
				target[key] = value;
			}
		}
	}

	/** Deterministic teardown: cancels all timers, aborts fetches, clears caches. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#dispatchStorageEvent = null;
		const siblings = ORIGIN_REALMS.get(this.#registeredOrigin);
		if (siblings) {
			siblings.delete(this);
			if (siblings.size === 0) {
				ORIGIN_REALMS.delete(this.#registeredOrigin);
			}
		}
		try {
			this.#membrane.dispose();
		} catch {
			// Ignore membrane teardown errors during realm dispose.
		}
		try {
			this.environment.dispose();
		} catch {
			// Ignore environment teardown errors during realm dispose.
		}
		this.#compileCache.clear();
		this.#compileCacheBySource.clear();
		this.#compileCacheBytes = 0;
		this.#l1EvalCache.clear();
		this.#moduleCache.clear();
		try {
			this.#backend.dispose();
		} catch {
			// Ignore backend teardown errors during realm dispose.
		}
	}

	#broadcastStorageEvent(
		key: string | null,
		oldValue: string | null,
		newValue: string | null,
		url: string,
	): void {
		const origin = this.environment.origin;
		const siblings = ORIGIN_REALMS.get(origin);
		if (!siblings || siblings.size <= 1) return;
		for (const sibling of siblings) {
			if (
				sibling === this ||
				sibling.#disposed ||
				sibling.environment.origin !== origin
			) {
				continue;
			}
			sibling.#dispatchStorageEvent?.(key, oldValue, newValue, url);
		}
	}

	#prepareSource(
		sourceText: string,
		ctx: StompRewriterContext,
	): {
		sourceText: string;
		code: string;
		prelowered: boolean;
		reexports?: ParsedReexport[];
		compiled?: unknown;
	} {
		const cacheLookupEligible =
			sourceText.length <= StompRealm.#COMPILE_CACHE_MAX_ENTRY_BYTES;
		if (cacheLookupEligible) {
			const direct = this.#compileCacheBySource.get(sourceText);
			if (
				direct !== undefined &&
				direct.type === ctx.type &&
				direct.specifier === ctx.specifier
			) {
				this.#cacheHits++;
				return direct.entry;
			}
		}
		const cacheKey = cacheLookupEligible
			? `${ctx.type}:${ctx.specifier ?? ''}:${sourceText.length}:${hashContentFast(sourceText)}`
			: '';
		if (cacheLookupEligible) {
			const cached = this.#compileCache.get(cacheKey);
			if (
				cached !== undefined &&
				cached.sourceText.length === sourceText.length &&
				cached.sourceText === sourceText
			) {
				this.#compileCacheBySource.set(sourceText, {
					key: cacheKey,
					type: ctx.type,
					specifier: ctx.specifier,
					entry: cached,
				});
				this.#cacheHits++;
				return cached;
			}
		}
		this.#cacheMisses++;

		let prepared = sourceText;
		let prelowered = false;
		let moduleLowered = false;
		let reexports: ParsedReexport[] | undefined;
		if (this.#rewriter) {
			const out = normalizeRewriterResult(this.#rewriter(prepared, ctx));
			prepared = out.code;
			prelowered = out.prelowered === true;
			moduleLowered = out.moduleLowered === true;
		}
		if (ctx.type === 'module' && !moduleLowered) {
			const parsed = parseModuleExports(prepared);
			prepared = parsed.code;
			if (parsed.reexports.length > 0) {
				reexports = parsed.reexports;
			}
		}

		const entryBytes = sourceText.length + prepared.length;
		const entry = {
			sourceText,
			code: prepared,
			prelowered,
		} as {
			sourceText: string;
			code: string;
			prelowered: boolean;
			reexports?: ParsedReexport[];
			compiled?: unknown;
			bytes: number;
		};
		if (reexports) entry.reexports = reexports;
		entry.bytes = entryBytes;
		if (
			cacheLookupEligible &&
			entryBytes <= StompRealm.#COMPILE_CACHE_MAX_ENTRY_BYTES
		) {
			const prev = this.#compileCache.get(cacheKey);
			if (prev) {
				this.#compileCacheBytes = Math.max(
					0,
					this.#compileCacheBytes - prev.bytes,
				);
				this.#compileCache.delete(cacheKey);
				const bySrc = this.#compileCacheBySource.get(prev.sourceText);
				if (bySrc !== undefined && bySrc.key === cacheKey) {
					this.#compileCacheBySource.delete(prev.sourceText);
				}
			}
			if (
				this.#compileCache.size >= this.#maxCacheEntries ||
				(this.#compileCache.size > 0 &&
					this.#compileCacheBytes + entryBytes >
						StompRealm.#COMPILE_CACHE_MAX_TOTAL_BYTES)
			) {
				const targetSize =
					this.#compileCache.size >= this.#maxCacheEntries
						? this.#maxCacheEntries - Math.max(1, this.#maxCacheEntries >> 3)
						: this.#maxCacheEntries - 1;
				for (const [oldestKey, oldest] of this.#compileCache) {
					this.#compileCache.delete(oldestKey);
					this.#compileCacheBytes = Math.max(
						0,
						this.#compileCacheBytes - oldest.bytes,
					);
					const bySrc = this.#compileCacheBySource.get(oldest.sourceText);
					if (bySrc !== undefined && bySrc.key === oldestKey) {
						this.#compileCacheBySource.delete(oldest.sourceText);
					}
					if (
						this.#compileCache.size <= targetSize &&
						this.#compileCacheBytes + entryBytes <=
							StompRealm.#COMPILE_CACHE_MAX_TOTAL_BYTES
					) {
						break;
					}
				}
			}
			this.#compileCache.set(cacheKey, entry);
			this.#compileCacheBySource.set(sourceText, {
				key: cacheKey,
				type: ctx.type,
				specifier: ctx.specifier,
				entry,
			});
			this.#compileCacheBytes += entryBytes;
		}
		return entry;
	}

	#getModuleRecord(specifier: string): Promise<Record<string, unknown>> {
		let pending = this.#moduleCache.get(specifier);
		if (!pending) {
			pending = this.#loadModule(specifier);
			this.#moduleCache.set(specifier, pending);
			pending.catch(() => {
				if (this.#moduleCache.get(specifier) === pending) {
					this.#moduleCache.delete(specifier);
				}
			});
		}
		return pending;
	}

	#resolveReexportSpecifier(from: string, parentSpecifier: string): string {
		if (hasSchemePrefix(from)) {
			return from;
		}
		if (this.#moduleLoader && !hasSchemePrefix(parentSpecifier)) {
			return from;
		}
		try {
			const base = new URL(parentSpecifier, this.environment.location.href);
			return new URL(from, base).href;
		} catch {
			return from;
		}
	}

	async #loadModule(specifier: string): Promise<Record<string, unknown>> {
		let loaded: string | Record<string, unknown>;
		if (this.#moduleLoader) {
			try {
				loaded = await this.#moduleLoader(specifier, this.environment.origin);
			} catch (error) {
				throw this.#membrane.toHostError(error);
			}
		} else {
			const resolved = new URL(specifier, this.environment.location.href);
			if (
				!this.environment.checkCSP({
					directive: 'script-src-elem',
					url: resolved.href,
				})
			) {
				throw new TypeError(
					`Blocked by virtual CSP (script-src-elem): ${resolved.href}`,
				);
			}
			const response = await this.environment.fetch(
				resolved.href,
				undefined,
				'script-src-elem',
			);
			if (!response.ok) {
				throw new TypeError(
					`Failed to import "${specifier}": HTTP ${response.status}`,
				);
			}
			loaded = await response.text();
		}

		if (typeof loaded === 'object' && loaded !== null) {
			return loaded;
		}

		const wrapped = this.#prepareSource(loaded, {
			type: 'module',
			specifier,
		});
		let result: unknown;
		try {
			result = this.#backend.evalRaw(
				wrapped.code,
				`${this.id}:${specifier}`,
				wrapped.prelowered,
			);
		} catch (thrown) {
			throw this.#membrane.toHostError(thrown);
		}
		if (wrapped.reexports && typeof result === 'function') {
			const resolvedReexports = await Promise.all(
				wrapped.reexports.map((re) =>
					this.#getModuleRecord(
						this.#resolveReexportSpecifier(re.specifier, specifier),
					),
				),
			);
			if (this.#disposed) {
				throw new TypeError(`StompRealm "${this.id}" has been disposed`);
			}
			try {
				result = (
					result as (
						exportsObj: Record<string, unknown>,
						reexportsArr: Record<string, unknown>[],
					) => unknown
				)(Object.create(null), resolvedReexports);
			} catch (thrown) {
				throw this.#membrane.toHostError(thrown);
			}
		}
		if (typeof result !== 'object' || result === null) {
			throw new TypeError(`Module "${specifier}" failed to produce exports`);
		}
		return result as Record<string, unknown>;
	}

	#isRealmSyntaxError(error: unknown): boolean {
		if (!error || typeof error !== 'object') return false;
		if (error instanceof SyntaxError) return true;
		return error instanceof this.#backend.SyntaxErrorCtor;
	}
}
