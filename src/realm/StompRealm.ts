// TC39 ShadowRealm-compliant execution primitive (StompRealm) with isolated
// realm backends (node:vm in Node, hidden iframe in browser main thread,
// Proxy compartment in Workers), content-hash compilation caching, virtualized
// environment hooks, and zero side effects on module import.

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

export interface StompRewriterContext {
	readonly type: 'script' | 'module';
	readonly specifier?: string;
}

export interface StompRewriterOutput {
	readonly code: string;
	/** True when the rewriter already lowered free globals to `__stomp_env__.<name>`, skipping `with(Proxy) + eval`. */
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
	return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0)
		.toString(16)
		.padStart(8, '0')}`;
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

	const makeStorage = (kind) => ({
		get length() { return safeCall(bridge.storageLength, kind); },
		key(index) { return safeCall(bridge.storageKey, kind, NumberCtor(index)); },
		getItem(k) { return safeCall(bridge.storageGet, kind, StringCtor(k)); },
		setItem(k, v) { safeCall(bridge.storageSet, kind, StringCtor(k), StringCtor(v)); },
		removeItem(k) { safeCall(bridge.storageRemove, kind, StringCtor(k)); },
		clear() { safeCall(bridge.storageClear, kind); },
	});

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

	const consoleObj = {
		log(...args) { safeCall(bridge.consoleCall, 'log', args); },
		info(...args) { safeCall(bridge.consoleCall, 'info', args); },
		warn(...args) { safeCall(bridge.consoleCall, 'warn', args); },
		error(...args) { safeCall(bridge.consoleCall, 'error', args); },
		debug(...args) { safeCall(bridge.consoleCall, 'debug', args); },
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
						const k = StringCtor(name).toLowerCase();
						return k in hdrMap ? hdrMap[k] : null;
					},
					has(name) {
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

	defineLazyGlobal('setTimeout', () => (fn, delay, ...args) => safeCall(bridge.setTimeout, fn, NumberCtor(delay || 0), args));
	defineLazyGlobal('clearTimeout', () => (id) => safeCall(bridge.clearTimeout, NumberCtor(id)));
	defineLazyGlobal('setInterval', () => (fn, delay, ...args) => safeCall(bridge.setInterval, fn, NumberCtor(delay || 0), args));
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
			c.close(code, reason);
		},
	};
}

// Lazily compiled shared vm.Script handles (zero import-time overhead) so
// creating a new StompRealm reuses pre-compiled V8 bytecode instead of
// re-parsing the wrapper/env scripts on every realm instantiation.
let sharedVmBootstrap: {
	readonly typeErrorScript: InstanceType<NodeVMLike['Script']>;
	readonly syntaxErrorScript: InstanceType<NodeVMLike['Script']>;
	readonly wrapperScript: InstanceType<NodeVMLike['Script']>;
	readonly envInstallerScript: InstanceType<NodeVMLike['Script']>;
	readonly freezeScript: InstanceType<NodeVMLike['Script']>;
} | null = null;

function getSharedVmBootstrap(vm: NodeVMLike) {
	if (!sharedVmBootstrap) {
		sharedVmBootstrap = {
			typeErrorScript: new vm.Script('TypeError'),
			syntaxErrorScript: new vm.Script('SyntaxError'),
			wrapperScript: new vm.Script(REALM_WRAPPER_FACTORY_SOURCE),
			envInstallerScript: new vm.Script(REALM_ENV_INSTALLER_SOURCE),
			freezeScript: new vm.Script(FREEZE_INTRINSICS_SOURCE),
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

/** Creates an isolated execution backend for a StompRealm or StompVM context. */
export function createRealmBackend(
	mode: IsolationMode = 'auto',
	initialSandbox?: Record<string, unknown>,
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

		return {
			mode: 'vm',
			globalObject: ctx,
			TypeErrorCtor,
			SyntaxErrorCtor,
			compileRaw(code: string, filename = 'stomp-realm.js'): unknown {
				return new vm.Script(code, { filename });
			},
			runCompiled(compiled: unknown): unknown {
				return (
					compiled as { runInContext: (c: Record<string, unknown>) => unknown }
				).runInContext(ctx);
			},
			evalRaw(code: string, filename = 'stomp-realm.js'): unknown {
				const script = new vm.Script(code, { filename });
				return script.runInContext(ctx);
			},
			createWrappedFunction(invoke, name, length) {
				return wrapperFactory(invoke, name, length);
			},
			installEnvironment(env, consoleHook, onLocalStorageChange) {
				const installer = boot.envInstallerScript.runInContext(ctx) as (
					bridge: Record<string, unknown>,
				) => StorageEventDispatcher;
				return installer(
					createEnvironmentBridge(env, consoleHook, onLocalStorageChange),
				);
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
			for (const [k, v] of Object.entries(initialSandbox)) {
				win[k] = v;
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
				return win.eval(code);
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

	let enteringCompartment = false;
	const runWithSanitizer = <T>(fn: () => T): T => {
		const sanitizer = getCompartmentStackSanitizers().get(compartmentGlobal);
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

	const runCompartment = (code: string): unknown => {
		const runner = new Function(
			'__scope__',
			`with (__scope__) { return eval(${JSON.stringify(`'use strict';\n${code}`)}); }`,
		) as (scope: Record<string, unknown>) => unknown;
		return runWithSanitizer(() => {
			enteringCompartment = true;
			try {
				return runner(withScopeProxy);
			} finally {
				enteringCompartment = false;
			}
		});
	};

	const compartmentEval = (src: unknown): unknown => {
		if (typeof src !== 'string') return src;
		return runCompartment(src);
	};

	const compartmentFunction = function Function(...fnArgs: unknown[]): unknown {
		const body = fnArgs.length > 0 ? String(fnArgs[fnArgs.length - 1]) : '';
		const params = fnArgs
			.slice(0, -1)
			.map((p) => String(p))
			.join(', ');
		return runCompartment(`(function(${params}) { 'use strict'; ${body} })`);
	};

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
		Uint16Array,
		Int16Array,
		Uint32Array,
		Int32Array,
		Float32Array,
		Float64Array,
		ArrayBuffer,
		DataView,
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

	const compartmentGlobal: Record<string, unknown> = new Proxy(backing, {
		has(target, prop) {
			if (prop === 'globalThis' || prop === 'self' || prop === 'window') {
				return true;
			}
			if (Reflect.has(target, prop)) {
				return true;
			}
			if (
				typeof prop === 'string' &&
				Object.prototype.hasOwnProperty.call(intrinsics, prop)
			) {
				return true;
			}
			return false;
		},
		get(target, prop, receiver) {
			if (prop === 'globalThis' || prop === 'self' || prop === 'window') {
				return receiver;
			}
			if (prop in target) {
				return Reflect.get(target, prop, target);
			}
			if (
				typeof prop === 'string' &&
				Object.prototype.hasOwnProperty.call(intrinsics, prop)
			) {
				return intrinsics[prop];
			}
			return undefined;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
		deleteProperty(target, prop) {
			return Reflect.deleteProperty(target, prop);
		},
	});

	// Separate lexical `with` proxy so bare identifier lookups stay captured
	// inside the compartment while `'X' in globalThis` remains accurate.
	const withScopeProxy: Record<string, unknown> = new Proxy(backing, {
		has(_target, prop) {
			if (prop === Symbol.unscopables) return false;
			return true;
		},
		get(target, prop) {
			if (prop === 'eval' && enteringCompartment) {
				enteringCompartment = false;
				return eval;
			}
			if (prop === 'globalThis' || prop === 'self' || prop === 'window') {
				return compartmentGlobal;
			}
			if (prop in target) {
				return Reflect.get(target, prop, target);
			}
			if (
				typeof prop === 'string' &&
				Object.prototype.hasOwnProperty.call(intrinsics, prop)
			) {
				return intrinsics[prop];
			}
			return undefined;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
		deleteProperty(target, prop) {
			return Reflect.deleteProperty(target, prop);
		},
	});

	return {
		mode: 'compartment',
		globalObject: compartmentGlobal,
		TypeErrorCtor: TypeError,
		SyntaxErrorCtor: SyntaxError,
		compileRaw(
			code: string,
			_filename?: string,
			prelowered?: boolean,
		): unknown {
			if (prelowered) {
				// Pre-lowered by Estrogen (`__stomp_env__.<name>`): zero `with(Proxy)`
				// and zero direct `eval` so V8 Maglev/TurboFan JITs natively.
				const fn = new Function('__stomp_env__', code);
				PRELOWERED_COMPARTMENT_FNS.add(fn);
				return fn;
			}
			return new Function(
				'__scope__',
				`with (__scope__) { return eval(${JSON.stringify(`'use strict';\n${code}`)}); }`,
			);
		},
		runCompiled(compiled: unknown): unknown {
			const scope = PRELOWERED_COMPARTMENT_FNS.has(compiled as object)
				? compartmentGlobal
				: withScopeProxy;
			return runWithSanitizer(() => {
				enteringCompartment = true;
				try {
					return (compiled as (s: Record<string, unknown>) => unknown)(scope);
				} finally {
					enteringCompartment = false;
				}
			});
		},
		evalRaw(code: string, filename?: string, prelowered?: boolean): unknown {
			if (prelowered) {
				const runner = new Function('__stomp_env__', code) as (
					scope: Record<string, unknown>,
				) => unknown;
				return runWithSanitizer(() => runner(compartmentGlobal));
			}
			// Run inside `with (__scope__)` + strict IIFE so global reads/writes hit
			// the compartment proxy and sloppy `this` never leaks host `globalThis`.
			void filename;
			return runCompartment(code);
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
			const installer = new Function(
				'__scope__',
				'__bridge__',
				`with (__scope__) { return (${REALM_ENV_INSTALLER_SOURCE})(__bridge__); }`,
			) as (
				scope: Record<string, unknown>,
				b: Record<string, unknown>,
			) => StorageEventDispatcher;
			return installer(withScopeProxy, bridge);
		},
		freezeIntrinsics() {
			// Avoid freezing shared host intrinsics in compartment mode.
		},
		dispose() {
			for (const key of Object.keys(backing)) {
				delete backing[key];
			}
		},
	};
}

/**
 * Lightweight ESM export rewriter for string modules evaluated in a realm
 * (supports `export const/let/var/function/class`, `export default`, and
 * `export { a, b as c }`, including single-line semicolon-separated minified code).
 */
function transformModuleSource(source: string): string {
	const exportedNames: Array<{ local: string; exported: string }> = [];
	let body = source;

	// `export default ...`
	body = body.replace(
		/(^|[\n;])\s*export\s+default\s+/g,
		(_m, lead: string) => `${lead}__stomp_exports__.default = `,
	);

	// `export async function name` / `export function name`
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

	// `export class Name`
	body = body.replace(
		/(^|[\n;])\s*export\s+class\s+([A-Za-z_$][\w$]*)/g,
		(_m, lead: string, name: string) => {
			exportedNames.push({ local: name, exported: name });
			return `${lead}class ${name}`;
		},
	);

	// `export const|let|var name = ...`
	body = body.replace(
		/(^|[\n;])\s*export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/g,
		(_m, lead: string, kind: string, name: string) => {
			exportedNames.push({ local: name, exported: name });
			return `${lead}${kind} ${name}`;
		},
	);

	// `export { a, b as c }`
	body = body.replace(
		/(^|[\n;])\s*export\s*\{([^}]+)\}\s*;?/g,
		(_m, lead: string, specList: string) => {
			for (const item of specList.split(',')) {
				const trimmed = item.trim();
				if (!trimmed) continue;
				const parts = trimmed.split(/\s+as\s+/);
				const local = parts[0].trim();
				const exported = (parts[1] ?? parts[0]).trim();
				exportedNames.push({ local, exported });
			}
			return lead;
		},
	);

	const assignments = exportedNames
		.map(
			({ local, exported }) =>
				`__stomp_exports__[${JSON.stringify(exported)}] = ${local};`,
		)
		.join('\n');

	return `(function(__stomp_exports__) {\n'use strict';\n${body}\n${assignments}\nreturn __stomp_exports__;\n})(Object.create(null))`;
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
		{ code: string; prelowered: boolean; compiled?: unknown }
	>();
	// L1 direct-string fast-path cache for short scripts (<= 4 KiB): skips
	// hashContent() and wrapper object allocation on repeat evaluate() calls.
	readonly #l1EvalCache = new Map<string, unknown>();
	readonly #moduleCache = new Map<string, Record<string, unknown>>();

	#disposed = false;
	#evaluations = 0;
	#imports = 0;
	#cacheHits = 0;
	#cacheMisses = 0;

	constructor(options: StompRealmOptions = {}) {
		this.id = options.id ?? `stomp-realm-${nextRealmSeq++}`;
		this.environment = new RealmEnvironment(options);
		this.#rewriter = options.rewriter;
		this.#moduleLoader = options.moduleLoader;
		this.#maxCacheEntries = options.maxCacheEntries ?? 256;
		this.#hasCsp = options.csp !== undefined;
		this.#evalFilename = `${this.id}:eval.js`;
		this.#registeredOrigin = this.environment.origin;

		this.#backend = createRealmBackend(options.isolationMode ?? 'auto');
		this.#compileRaw = this.#backend.compileRaw;
		this.#runCompiled = this.#backend.runCompiled;

		if (options.exposeEnvironment !== false) {
			const dispatcher = this.#backend.installEnvironment(
				this.environment,
				options.consoleHook,
				(key, oldValue, newValue, url) => {
					this.#broadcastStorageEvent(key, oldValue, newValue, url);
				},
			);
			if (typeof dispatcher === 'function') {
				this.#dispatchStorageEvent = dispatcher;
			}
		}
		if (options.freezeIntrinsics) {
			this.#backend.freezeIntrinsics();
		}

		let siblings = ORIGIN_REALMS.get(this.#registeredOrigin);
		if (!siblings) {
			siblings = new Set();
			ORIGIN_REALMS.set(this.#registeredOrigin, siblings);
		}
		siblings.add(this);

		const hostAdapter = createHostMembraneAdapter('host');
		const realmAdapter: MembraneRealmAdapter = {
			id: this.id,
			TypeErrorCtor: this.#backend.TypeErrorCtor,
			createWrappedFunction: (invoke, name, length) =>
				this.#backend.createWrappedFunction(invoke, name, length),
		};

		this.#membrane = new CallableMembrane(
			hostAdapter,
			realmAdapter,
			options.debugHook,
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
				const oldest = this.#l1EvalCache.keys().next().value;
				if (oldest !== undefined) this.#l1EvalCache.delete(oldest);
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
					const oldest = this.#l1EvalCache.keys().next().value;
					if (oldest !== undefined) this.#l1EvalCache.delete(oldest);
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

		let exportsRecord = this.#moduleCache.get(spec);
		if (!exportsRecord) {
			exportsRecord = await this.#loadModule(spec);
			if (this.#disposed) {
				throw new TypeError(`StompRealm "${this.id}" has been disposed`);
			}
			this.#moduleCache.set(spec, exportsRecord);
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
		for (const [key, value] of Object.entries(installer)) {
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
		this.#membrane.dispose();
		this.environment.dispose();
		this.#compileCache.clear();
		this.#l1EvalCache.clear();
		this.#moduleCache.clear();
		this.#backend.dispose();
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
	): { code: string; prelowered: boolean; compiled?: unknown } {
		const cacheKey = `${ctx.type}:${ctx.specifier ?? ''}:${hashContent(sourceText)}`;
		const cached = this.#compileCache.get(cacheKey);
		if (cached !== undefined) {
			this.#cacheHits++;
			return cached;
		}
		this.#cacheMisses++;

		let prepared = sourceText;
		let prelowered = false;
		let moduleLowered = false;
		if (this.#rewriter) {
			const out = normalizeRewriterResult(this.#rewriter(prepared, ctx));
			prepared = out.code;
			prelowered = out.prelowered === true;
			moduleLowered = out.moduleLowered === true;
		}
		if (ctx.type === 'module' && !moduleLowered) {
			prepared = transformModuleSource(prepared);
		}

		if (this.#compileCache.size >= this.#maxCacheEntries) {
			const oldest = this.#compileCache.keys().next().value;
			if (oldest !== undefined) {
				this.#compileCache.delete(oldest);
			}
		}
		const entry: { code: string; prelowered: boolean; compiled?: unknown } = {
			code: prepared,
			prelowered,
		};
		this.#compileCache.set(cacheKey, entry);
		return entry;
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
