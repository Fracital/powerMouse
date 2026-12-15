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
	): void;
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

	if (!('window' in g)) defineGlobal('window', g);
	if (!('self' in g)) defineGlobal('self', g);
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
		storageSet: (kind: 'local' | 'session', key: string, value: string) =>
			kind === 'local'
				? env.localStorage.setItem(key, value)
				: env.sessionStorage.setItem(key, value),
		storageRemove: (kind: 'local' | 'session', key: string) =>
			kind === 'local'
				? env.localStorage.removeItem(key)
				: env.sessionStorage.removeItem(key),
		storageClear: (kind: 'local' | 'session') =>
			kind === 'local' ? env.localStorage.clear() : env.sessionStorage.clear(),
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
			installEnvironment(env, consoleHook) {
				const installer = boot.envInstallerScript.runInContext(ctx) as (
					bridge: Record<string, unknown>,
				) => void;
				installer(createEnvironmentBridge(env, consoleHook));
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
			installEnvironment(env, consoleHook) {
				const installer = win.eval(REALM_ENV_INSTALLER_SOURCE) as (
					bridge: Record<string, unknown>,
				) => void;
				installer(createEnvironmentBridge(env, consoleHook));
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
	const runCompartment = (code: string): unknown => {
		const runner = new Function(
			'__scope__',
			`with (__scope__) { return eval(${JSON.stringify(`'use strict';\n${code}`)}); }`,
		) as (scope: Record<string, unknown>) => unknown;
		enteringCompartment = true;
		try {
			return runner(compartmentGlobal);
		} finally {
			enteringCompartment = false;
		}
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
		has(_target, prop) {
			if (prop === Symbol.unscopables) return false;
			return true;
		},
		get(target, prop, receiver) {
			if (prop === 'eval' && enteringCompartment) {
				enteringCompartment = false;
				return eval;
			}
			if (prop === 'globalThis' || prop === 'self' || prop === 'window') {
				return receiver;
			}
			if (prop in target) {
				return Reflect.get(target, prop, target);
			}
			if (typeof prop === 'string' && prop in intrinsics) {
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
				return new Function('__stomp_env__', code);
			}
			return new Function(
				'__scope__',
				`with (__scope__) { return eval(${JSON.stringify(`'use strict';\n${code}`)}); }`,
			);
		},
		runCompiled(compiled: unknown): unknown {
			enteringCompartment = true;
			try {
				return (compiled as (scope: Record<string, unknown>) => unknown)(
					compartmentGlobal,
				);
			} finally {
				enteringCompartment = false;
			}
		},
		evalRaw(code: string, filename?: string, prelowered?: boolean): unknown {
			if (prelowered) {
				const runner = new Function('__stomp_env__', code) as (
					scope: Record<string, unknown>,
				) => unknown;
				return runner(compartmentGlobal);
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
		installEnvironment(env, consoleHook) {
			const bridge = createEnvironmentBridge(env, consoleHook);
			const installer = new Function(
				'__scope__',
				'__bridge__',
				`with (__scope__) { (${REALM_ENV_INSTALLER_SOURCE})(__bridge__); }`,
			) as (scope: Record<string, unknown>, b: Record<string, unknown>) => void;
			installer(compartmentGlobal, bridge);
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
	readonly #compileCache = new Map<
		string,
		{ code: string; prelowered: boolean; compiled?: unknown }
	>();
	// L1 direct-string fast-path cache for short scripts (<= 4 KiB): skips
	// hashContent() and CSP object allocation on repeat evaluate() calls.
	readonly #l1EvalCache = new Map<
		string,
		{ compiled: unknown; cspApproved: boolean }
	>();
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

		this.#backend = createRealmBackend(options.isolationMode ?? 'auto');

		if (options.exposeEnvironment !== false) {
			this.#backend.installEnvironment(this.environment, options.consoleHook);
		}
		if (options.freezeIntrinsics) {
			this.#backend.freezeIntrinsics();
		}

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
			!this.environment.checkCSP({
				directive: 'script-src',
				text: sourceText,
			})
		) {
			throw new TypeError(
				`Blocked by virtual CSP (script-src) in StompRealm "${this.id}"`,
			);
		}

		// L1 direct-string fast-path for repeated short scripts (<= 4 KiB).
		if (sourceText.length <= 4096 && this.#backend.runCompiled) {
			const l1 = this.#l1EvalCache.get(sourceText);
			if (l1 !== undefined && l1.cspApproved) {
				this.#evaluations++;
				this.#cacheHits++;
				let fastRes: unknown;
				try {
					fastRes = this.#backend.runCompiled(l1.compiled);
				} catch (thrown) {
					throw this.#membrane.toHostError(thrown);
				}
				return this.#membrane.wrapForHost(fastRes);
			}
		}

		this.#evaluations++;
		const entry = this.#prepareSource(sourceText, { type: 'script' });

		let rawResult: unknown;
		if (this.#backend.compileRaw && this.#backend.runCompiled) {
			// Separate parse-time compilation from execution so only parse errors
			// map to host SyntaxError; runtime SyntaxError throws become host TypeError
			// per TC39 ShadowRealm PerformShadowRealmEval.
			if (entry.compiled === undefined) {
				try {
					entry.compiled = this.#backend.compileRaw(
						entry.code,
						`${this.id}:eval.js`,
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
				this.#l1EvalCache.set(sourceText, {
					compiled: entry.compiled,
					cspApproved: true,
				});
			}
			try {
				rawResult = this.#backend.runCompiled(entry.compiled);
			} catch (thrown) {
				throw this.#membrane.toHostError(thrown);
			}
		} else {
			try {
				rawResult = this.#backend.evalRaw(
					entry.code,
					`${this.id}:eval.js`,
					entry.prelowered,
				);
			} catch (thrown) {
				throw this.#membrane.toHostError(thrown);
			}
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

	/** Deterministic teardown: cancels all timers, aborts fetches, clears caches. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#membrane.dispose();
		this.environment.dispose();
		this.#compileCache.clear();
		this.#l1EvalCache.clear();
		this.#moduleCache.clear();
		this.#backend.dispose();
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
