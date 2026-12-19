// Lazy origin-scoped Web Platform API installer for Worker-DOM realms.
// Installs storage, worker, messaging, WebAudio, and WebRTC globals via
// memoized Object.defineProperty getters so boot allocates zero instances
// until a page actually reads an API.

import type { VirtualCookieJar } from '../realm/environment';
import {
	createVirtualMessageChannel,
	SharedWorkerRegistry,
	VirtualCache,
	VirtualCacheStorage,
	VirtualCookieStore,
	VirtualIDBFactory,
	VirtualIDBKeyRange,
	VirtualLockManager,
	VirtualMessagePort,
	VirtualNavigation,
	VirtualPermissions,
	VirtualSharedWorker,
	VirtualWorker,
	type CacheOriginRegistry,
	type IDBOriginRegistry,
	type LockOriginRegistry,
	type VirtualPermissionState,
	type VirtualSharedWorkerOptions,
	type VirtualWorkerOptions,
} from '../realm/mdnIndexedDbAndWorkers';
import {
	VirtualAnalyserNode,
	VirtualAudioBuffer,
	VirtualAudioContext,
	VirtualBiquadFilterNode,
	VirtualGainNode,
	VirtualMediaStream,
	VirtualMediaStreamTrack,
	VirtualOfflineAudioContext,
	VirtualOscillatorNode,
	VirtualRTCDataChannel,
	VirtualRTCIceCandidate,
	VirtualRTCPeerConnection,
	VirtualRTCSessionDescription,
	VirtualRTCSignalingContext,
	type VirtualAudioContextOptions,
	type VirtualRTCConfiguration,
} from '../realm/mdnWebAudioRtc';
import { markNative, markNativePrototype } from './nativeSpoof';

export interface WorkerPlatformApisOptions {
	url: string;
	getUrl?: () => string;
	onUrlChange?: (url: string, options?: { replace?: boolean }) => void;
	origin: string;
	fetchFn?: typeof fetch;
	idbRegistry?: IDBOriginRegistry;
	cacheRegistry?: CacheOriginRegistry;
	lockRegistry?: LockOriginRegistry;
	sharedWorkerRegistry?: SharedWorkerRegistry;
	cookieJar?: VirtualCookieJar;
	signalingContext?: VirtualRTCSignalingContext;
	initialPermissions?: Record<string, VirtualPermissionState>;
	scriptLoader?: (url: string) => string | Promise<string>;
	syncScriptLoader?: (url: string) => string;
	resolveBlobUrl?: (url: string) => Blob | undefined;
	getNavigatorSnapshot?: () => Record<string, unknown>;
}

export interface WorkerPlatformApisHandle {
	dispose(): void;
}

export class VirtualMessageChannel {
	readonly port1: VirtualMessagePort;
	readonly port2: VirtualMessagePort;

	constructor() {
		const { port1, port2 } = createVirtualMessageChannel();
		this.port1 = port1;
		this.port2 = port2;
	}
}

interface InstalledProperty {
	obj: Record<string, unknown>;
	key: string;
	previous: PropertyDescriptor | undefined;
}

function resolveSafeUrlAndOrigin(
	rawUrl: string,
	rawOrigin: string,
): { url: string; origin: string } {
	const trimmedUrl = String(rawUrl || '').trim();
	const trimmedOrigin = String(rawOrigin || '').trim();

	let parsedUrl: URL | null = null;
	if (trimmedUrl) {
		try {
			parsedUrl = new URL(trimmedUrl);
		} catch {
			if (trimmedOrigin) {
				try {
					parsedUrl = new URL(trimmedUrl, trimmedOrigin);
				} catch {
					parsedUrl = null;
				}
			}
		}
	}
	if (!parsedUrl && trimmedOrigin) {
		try {
			parsedUrl = new URL(trimmedOrigin);
		} catch {
			parsedUrl = null;
		}
	}

	const url = parsedUrl ? parsedUrl.href : 'https://example.invalid/';
	let origin = trimmedOrigin;
	if (!origin) {
		origin = parsedUrl ? parsedUrl.origin : 'https://example.invalid';
	} else {
		try {
			origin = new URL(origin).origin;
		} catch {
			// Keep non-URL origin tokens such as "null" verbatim.
		}
	}
	return { url, origin };
}

function defineLazyProperty(
	obj: Record<string, unknown>,
	key: string,
	factory: () => unknown,
	installed: InstalledProperty[],
): void {
	const previous = Object.getOwnPropertyDescriptor(obj, key);
	let initialized = false;
	let memoized: unknown;

	const get = markNative(
		function lazyGet(): unknown {
			if (!initialized) {
				memoized = factory();
				initialized = true;
			}
			try {
				Object.defineProperty(obj, key, {
					value: memoized,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			} catch {
				// Keep accessor if redefining fails on a proxy or exotic object.
			}
			return memoized;
		},
		`get ${key}`,
		0,
	);

	const set = markNative(
		function lazySet(next: unknown): void {
			memoized = next;
			initialized = true;
			try {
				Object.defineProperty(obj, key, {
					value: next,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			} catch {
				// Keep accessor if redefining fails on a proxy or exotic object.
			}
		},
		`set ${key}`,
		1,
	);

	try {
		Object.defineProperty(obj, key, {
			configurable: true,
			enumerable: true,
			get,
			set,
		});
		installed.push({ obj, key, previous });
	} catch {
		// Skip non-configurable properties on the target object.
	}
}

const MAX_PREFETCHED_IMPORT_SCRIPTS = 16;
const MAX_NATIVE_MODULE_WORKER_GRAPH = 64;

/**
 * Rewrites static ES module `import` / `export ... from` specifiers and
 * `import.meta.url` inside a module worker script so a same-origin HTTP(S)
 * module worker fetched via the proxied loader can execute natively inside
 * a nested `new Worker(blobUrl, { type: 'module' })` without hitting the
 * host origin for relative module imports or `import.meta.url`.
 *
 * Returns `{ code, dependencies }` where `dependencies` are resolved HTTP(S)
 * module URLs (plus `dynamicImportDetected` if a non-literal dynamic import
 * is present).
 */
export function rewriteModuleWorkerSpecifiers(
	source: string,
	moduleUrl: string,
	resolveSpecifier: (specifier: string, importerUrl: string) => string | null,
): string {
	const metaUrlJson = JSON.stringify(moduleUrl);
	const replaceSpec = (spec: string): string => {
		const mapped = resolveSpecifier(spec, moduleUrl);
		return mapped ?? spec;
	};
	// 1. Static import/export-from clauses:
	//    import ... from 'spec'
	//    export ... from 'spec'
	//    import 'spec'
	let out = source.replace(
		/(\b(?:import|export)\b[^;'"`]*?\bfrom\s*)(["'])([^"']+)\2/g,
		(_m, prefix: string, quote: string, spec: string) =>
			`${prefix}${quote}${replaceSpec(spec)}${quote}`,
	);
	out = out.replace(
		/(^|[;{}\n\r]\s*)(import\s*)(["'])([^"']+)\3/g,
		(_m, lead: string, kw: string, quote: string, spec: string) =>
			`${lead}${kw}${quote}${replaceSpec(spec)}${quote}`,
	);
	// 2. Static string-literal dynamic imports: import('spec') / import("spec")
	out = out.replace(
		/(\bimport\s*\(\s*)(["'])([^"']+)\2(\s*\))/g,
		(_m, open: string, quote: string, spec: string, close: string) =>
			`${open}${quote}${replaceSpec(spec)}${quote}${close}`,
	);
	// 3. import.meta.url -> resolved HTTP(S) module URL string literal
	out = out.replace(/\bimport\.meta\.url\b/g, metaUrlJson);
	return out;
}

/**
 * Extracts static and string-literal dynamic ES module specifiers from source,
 * resolved against `moduleUrl`.
 */
export function discoverModuleWorkerDependencies(
	source: string,
	moduleUrl: string,
): string[] {
	const deps: string[] = [];
	const seen = new Set<string>();
	const add = (raw: string): void => {
		const trimmed = raw.trim();
		if (!trimmed) return;
		try {
			const resolved = new URL(trimmed, moduleUrl);
			if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
				return;
			}
			const href = resolved.href;
			if (!seen.has(href)) {
				seen.add(href);
				deps.push(href);
			}
		} catch {
			// Ignore malformed/bare specifiers.
		}
	};
	const fromRe = /\b(?:import|export)\b[^;'"`]*?\bfrom\s*(["'])([^"']+)\1/g;
	let m: RegExpExecArray | null;
	while ((m = fromRe.exec(source)) !== null) {
		if (m[2]) add(m[2]);
	}
	const bareImportRe = /(?:^|[;{}\n\r]\s*)import\s*(["'])([^"']+)\1/g;
	while ((m = bareImportRe.exec(source)) !== null) {
		if (m[2]) add(m[2]);
	}
	const dynRe = /\bimport\s*\(\s*(["'])([^"']+)\1\s*\)/g;
	while ((m = dynRe.exec(source)) !== null) {
		if (m[2]) add(m[2]);
	}
	return deps;
}

/**
 * Discovers statically known `importScripts(...)` target URLs inside a classic
 * worker script so async-transport runtimes (without `crossOriginIsolated`
 * SharedArrayBuffer/Atomics) can pre-fetch them before evaluating the worker.
 *
 * Covers both direct literal calls (`importScripts('a.js', 'b.js')`) and
 * webpack 5 classic worker chunk maps (`i.p="/assets/"`,
 * `i.u=e=>""+({123:"hash",...})[e]+".js"`).
 */
export function discoverClassicWorkerImportScripts(
	source: string,
	scriptUrl: string,
): string[] {
	if (!source || !source.includes('importScripts')) return [];
	const discovered: string[] = [];
	const seen = new Set<string>();
	const addUrl = (raw: string, base: string): void => {
		if (discovered.length >= MAX_PREFETCHED_IMPORT_SCRIPTS) return;
		const trimmed = raw.trim();
		if (!trimmed) return;
		try {
			const resolved = new URL(trimmed, base);
			if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
				return;
			}
			const href = resolved.href;
			if (!seen.has(href)) {
				seen.add(href);
				discovered.push(href);
			}
		} catch {
			// Ignore malformed URLs.
		}
	};

	// 1. Direct static string literal calls: importScripts('a.js', "b.js")
	const directRe = /\bimportScripts\s*\(([^)]*)\)/g;
	let directMatch: RegExpExecArray | null;
	while ((directMatch = directRe.exec(source)) !== null) {
		const argsSrc = directMatch[1] ?? '';
		const strRe = /(["'])([^"'\\]+)\1/g;
		let strMatch: RegExpExecArray | null;
		while ((strMatch = strRe.exec(argsSrc)) !== null) {
			if (strMatch[2]) addUrl(strMatch[2], scriptUrl);
		}
	}

	// 2. Webpack 5 classic worker chunk loader:
	//    i.p="/assets/"
	//    i.u=e=>""+({276171:"d6f391d398ea9189",...})[e]+".js"
	const publicPaths = new Map<string, string>();
	const pubPathRe =
		/(?:^|[;,({\s])([$_a-zA-Z][$_a-zA-Z0-9]*)\.p\s*=\s*(["'])([^"']+)\2/g;
	let pubMatch: RegExpExecArray | null;
	while ((pubMatch = pubPathRe.exec(source)) !== null) {
		if (pubMatch[1] && pubMatch[3] !== undefined) {
			publicPaths.set(pubMatch[1], pubMatch[3]);
		}
	}

	const webpackMapRe =
		/([$_a-zA-Z][$_a-zA-Z0-9]*)\.u\s*=\s*(?:[$_a-zA-Z][$_a-zA-Z0-9]*|\([^)]*\))\s*=>\s*(?:["']{2}\s*\+\s*)?\(\{([^}]+)\}\)\s*\[[^\]]+\]\s*\+\s*(["'])(\.[a-zA-Z0-9._-]+)\3/g;
	let mapMatch: RegExpExecArray | null;
	while ((mapMatch = webpackMapRe.exec(source)) !== null) {
		const ident = mapMatch[1] ?? '';
		const mapBody = mapMatch[2] ?? '';
		const ext = mapMatch[4] ?? '.js';
		const pubPath = publicPaths.get(ident) ?? './';
		let baseForChunks: string;
		try {
			baseForChunks = new URL(pubPath, scriptUrl).href;
		} catch {
			baseForChunks = scriptUrl;
		}
		const entryRe = /:\s*(["'])([^"'\\]+)\1/g;
		let entryMatch: RegExpExecArray | null;
		while ((entryMatch = entryRe.exec(mapBody)) !== null) {
			if (entryMatch[2]) {
				addUrl(`${entryMatch[2]}${ext}`, baseForChunks);
			}
		}
	}

	return discovered;
}

export function installWorkerPlatformApis(
	target: Record<string, unknown>,
	options: WorkerPlatformApisOptions,
): WorkerPlatformApisHandle {
	const { url, origin } = resolveSafeUrlAndOrigin(options.url, options.origin);
	const getCurrentUrl = (): string => {
		const live = options.getUrl?.();
		return live ? resolveSafeUrlAndOrigin(live, origin).url : url;
	};
	const installed: InstalledProperty[] = [];

	let disposed = false;
	let activeWorkers: Set<VirtualWorker> | null = null;
	let ownedSharedWorkerRegistry: SharedWorkerRegistry | null = null;
	let activeAudioContexts: Set<VirtualAudioContext> | null = null;
	let ownedSignalingContext: VirtualRTCSignalingContext | null = null;
	let activePeerConnections: Set<VirtualRTCPeerConnection> | null = null;
	let audioContextCtor:
		| (new (ctxOptions?: VirtualAudioContextOptions) => VirtualAudioContext)
		| null = null;

	const getDefaultScriptLoader = ():
		((scriptUrl: string) => string | Promise<string>) | undefined => {
		if (options.scriptLoader) return options.scriptLoader;
		const fetchFn = options.fetchFn;
		if (!fetchFn) return undefined;
		return async (scriptUrl: string): Promise<string> => {
			const res = await fetchFn(scriptUrl);
			if (!res.ok) {
				throw new Error(
					`Failed to load worker script ${scriptUrl}: HTTP ${res.status}`,
				);
			}
			return await res.text();
		};
	};

	const getAudioContextCtor = () => {
		if (!audioContextCtor) {
			class ScopedAudioContext extends VirtualAudioContext {
				constructor(ctxOptions?: VirtualAudioContextOptions) {
					super(ctxOptions);
					if (!activeAudioContexts) activeAudioContexts = new Set();
					activeAudioContexts.add(this);
				}

				override async close(): Promise<void> {
					activeAudioContexts?.delete(this);
					return VirtualAudioContext.prototype.close.call(this);
				}
			}
			markNativePrototype(ScopedAudioContext, 'AudioContext');
			audioContextCtor = ScopedAudioContext;
		}
		return audioContextCtor;
	};

	// Origin-scoped storage and navigation instances
	defineLazyProperty(
		target,
		'indexedDB',
		() => {
			markNativePrototype(VirtualIDBFactory, 'IDBFactory');
			return new VirtualIDBFactory(origin, options.idbRegistry);
		},
		installed,
	);
	defineLazyProperty(
		target,
		'IDBKeyRange',
		() => {
			markNativePrototype(VirtualIDBKeyRange, 'IDBKeyRange');
			return VirtualIDBKeyRange;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'caches',
		() => {
			markNativePrototype(VirtualCache, 'Cache');
			markNativePrototype(VirtualCacheStorage, 'CacheStorage');
			return new VirtualCacheStorage(origin, {
				registry: options.cacheRegistry,
				fetch: options.fetchFn,
			});
		},
		installed,
	);
	defineLazyProperty(
		target,
		'Cache',
		() => {
			markNativePrototype(VirtualCache, 'Cache');
			return VirtualCache;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'CacheStorage',
		() => {
			markNativePrototype(VirtualCacheStorage, 'CacheStorage');
			return VirtualCacheStorage;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'cookieStore',
		() => {
			markNativePrototype(VirtualCookieStore, 'CookieStore');
			return new VirtualCookieStore(getCurrentUrl(), options.cookieJar);
		},
		installed,
	);
	defineLazyProperty(
		target,
		'navigation',
		() => {
			markNativePrototype(VirtualNavigation, 'Navigation');
			return new VirtualNavigation(getCurrentUrl(), options.onUrlChange);
		},
		installed,
	);

	// Workers and messaging
	defineLazyProperty(
		target,
		'Worker',
		() => {
			const defaultScriptLoader = getDefaultScriptLoader();
			const canUseNativeNestedWorker =
				typeof Worker === 'function' &&
				typeof WorkerGlobalScope !== 'undefined' &&
				typeof self !== 'undefined' &&
				self instanceof WorkerGlobalScope &&
				typeof URL !== 'undefined' &&
				typeof URL.createObjectURL === 'function' &&
				typeof URL.revokeObjectURL === 'function';

			const isVirtualPortLike = (val: unknown): val is VirtualMessagePort =>
				val instanceof VirtualMessagePort;

			const isNativeMessagePort = (val: unknown): val is MessagePort =>
				typeof MessagePort !== 'undefined' && val instanceof MessagePort;

			const isWorkerOffscreenCanvasLike = (
				val: unknown,
			): val is { getNativeOffscreen: () => OffscreenCanvas | null } => {
				if (!val || typeof val !== 'object') return false;
				if ('tagName' in val) return false;
				return (
					typeof (val as { getNativeOffscreen?: unknown })
						.getNativeOffscreen === 'function'
				);
			};

			const transferredNativePorts = new WeakSet<MessagePort>();

			const markTransferredPorts = (transfers: Transferable[]): void => {
				for (const item of transfers) {
					if (isNativeMessagePort(item)) {
						transferredNativePorts.add(item);
					}
				}
			};

			const bridgeVirtualPortToNative = (
				vPort: VirtualMessagePort,
				bridgedPorts: Map<VirtualMessagePort, MessagePort>,
				nativeToVirtualPorts: Map<MessagePort, VirtualMessagePort>,
				nativeTransfers: Transferable[],
			): MessagePort => {
				const existing = bridgedPorts.get(vPort);
				if (existing) {
					if (
						!transferredNativePorts.has(existing) &&
						!nativeTransfers.includes(existing)
					) {
						nativeTransfers.push(existing);
					}
					return existing;
				}
				const ch = new MessageChannel();
				bridgedPorts.set(vPort, ch.port2);
				nativeToVirtualPorts.set(ch.port2, vPort);
				nativeTransfers.push(ch.port2);
				ch.port1.onmessage = (ev) => {
					const data = rewriteNativeToVirtual(
						ev.data,
						bridgedPorts,
						nativeToVirtualPorts,
					);
					vPort.postMessage(data);
				};
				ch.port1.start();
				vPort.addEventListener('message', (ev) => {
					const transfers: Transferable[] = [];
					const data = rewriteVirtualToNative(
						ev.data,
						bridgedPorts,
						nativeToVirtualPorts,
						transfers,
					);
					if (transfers.length > 0) {
						ch.port1.postMessage(data, transfers);
						markTransferredPorts(transfers);
					} else {
						ch.port1.postMessage(data);
					}
				});
				vPort.start();
				return ch.port2;
			};

			const bridgeNativePortToVirtual = (
				nPort: MessagePort,
				bridgedPorts: Map<VirtualMessagePort, MessagePort>,
				nativeToVirtualPorts: Map<MessagePort, VirtualMessagePort>,
			): VirtualMessagePort => {
				const existing = nativeToVirtualPorts.get(nPort);
				if (existing) return existing;
				const { port1, port2 } = createVirtualMessageChannel();
				nativeToVirtualPorts.set(nPort, port2);
				bridgedPorts.set(port2, nPort);
				nPort.onmessage = (ev) => {
					const data = rewriteNativeToVirtual(
						ev.data,
						bridgedPorts,
						nativeToVirtualPorts,
					);
					port1.postMessage(data);
				};
				nPort.start();
				port1.addEventListener('message', (ev) => {
					const transfers: Transferable[] = [];
					const data = rewriteVirtualToNative(
						ev.data,
						bridgedPorts,
						nativeToVirtualPorts,
						transfers,
					);
					if (transfers.length > 0) {
						nPort.postMessage(data, transfers);
						markTransferredPorts(transfers);
					} else {
						nPort.postMessage(data);
					}
				});
				port1.start();
				return port2;
			};

			const rewriteVirtualToNative = (
				val: unknown,
				bridgedPorts: Map<VirtualMessagePort, MessagePort>,
				nativeToVirtualPorts: Map<MessagePort, VirtualMessagePort>,
				nativeTransfers: Transferable[],
				seen = new WeakMap<object, unknown>(),
			): unknown => {
				if (isVirtualPortLike(val)) {
					return bridgeVirtualPortToNative(
						val,
						bridgedPorts,
						nativeToVirtualPorts,
						nativeTransfers,
					);
				}
				if (isWorkerOffscreenCanvasLike(val)) {
					const native = val.getNativeOffscreen();
					if (native && typeof native === 'object') return native;
					return val;
				}
				if (!val || typeof val !== 'object') return val;
				if (seen.has(val)) return seen.get(val);
				if (Array.isArray(val)) {
					const copy = new Array<unknown>(val.length);
					seen.set(val, copy);
					let changed = false;
					for (let i = 0; i < val.length; i++) {
						if (i in val) {
							const next = rewriteVirtualToNative(
								val[i],
								bridgedPorts,
								nativeToVirtualPorts,
								nativeTransfers,
								seen,
							);
							copy[i] = next;
							if (next !== val[i]) changed = true;
						}
					}
					if (!changed) {
						seen.set(val, val);
						return val;
					}
					return copy;
				}
				const proto = Object.getPrototypeOf(val);
				if (proto === Object.prototype || proto === null) {
					const copy: Record<string, unknown> =
						proto === null ? Object.create(null) : {};
					seen.set(val, copy);
					let changed = false;
					for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
						const next = rewriteVirtualToNative(
							v,
							bridgedPorts,
							nativeToVirtualPorts,
							nativeTransfers,
							seen,
						);
						copy[k] = next;
						if (next !== v) changed = true;
					}
					if (!changed) {
						seen.set(val, val);
						return val;
					}
					return copy;
				}
				return val;
			};

			const rewriteNativeToVirtual = (
				val: unknown,
				bridgedPorts: Map<VirtualMessagePort, MessagePort>,
				nativeToVirtualPorts: Map<MessagePort, VirtualMessagePort>,
				seen = new WeakMap<object, unknown>(),
			): unknown => {
				if (isNativeMessagePort(val)) {
					return bridgeNativePortToVirtual(
						val,
						bridgedPorts,
						nativeToVirtualPorts,
					);
				}
				if (!val || typeof val !== 'object') return val;
				if (seen.has(val)) return seen.get(val);
				if (Array.isArray(val)) {
					const copy = new Array<unknown>(val.length);
					seen.set(val, copy);
					let changed = false;
					for (let i = 0; i < val.length; i++) {
						if (i in val) {
							const next = rewriteNativeToVirtual(
								val[i],
								bridgedPorts,
								nativeToVirtualPorts,
								seen,
							);
							copy[i] = next;
							if (next !== val[i]) changed = true;
						}
					}
					if (!changed) {
						seen.set(val, val);
						return val;
					}
					return copy;
				}
				const proto = Object.getPrototypeOf(val);
				if (proto === Object.prototype || proto === null) {
					const copy: Record<string, unknown> =
						proto === null ? Object.create(null) : {};
					seen.set(val, copy);
					let changed = false;
					for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
						const next = rewriteNativeToVirtual(
							v,
							bridgedPorts,
							nativeToVirtualPorts,
							seen,
						);
						copy[k] = next;
						if (next !== v) changed = true;
					}
					if (!changed) {
						seen.set(val, val);
						return val;
					}
					return copy;
				}
				return val;
			};

			const FETCH_PORT_MSG_KEY = '__stomp_vdom_fetch_port__';
			const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

			const buildNestedWorkerFetchShim = (creatorUrl: string): string => {
				const baseJson = JSON.stringify(creatorUrl);
				return (
					`(function(){try{` +
					`if(typeof self==='undefined'||typeof self.addEventListener!=='function')return;` +
					`var nativeFetch=typeof self.fetch==='function'?self.fetch.bind(self):null;` +
					`if(!nativeFetch)return;` +
					`var baseUrl=${baseJson};` +
					`var proxyPort=null;` +
					`var nextId=1;` +
					`var pending=new Map();` +
					`var queued=[];` +
					`function isLocalUrl(u){return /^(?:data|blob):/i.test(String(u||'').trim());}` +
					`function resolveGuestUrl(u){try{return new URL(String(u),baseUrl).href;}catch(_){return String(u);}}` +
					`function toHeaderPairs(h){var out=[];if(!h)return out;if(typeof h.forEach==='function'){h.forEach(function(v,k){out.push([String(k),String(v)]);});return out;}if(Array.isArray(h)){for(var i=0;i<h.length;i++){var p=h[i];if(p&&p.length>=2)out.push([String(p[0]),String(p[1])]);}return out;}if(typeof h==='object'){var keys=Object.keys(h);for(var j=0;j<keys.length;j++){out.push([keys[j],String(h[keys[j]])]);}}return out;}` +
					`function mergeHeaders(base,extra){var h=new Headers();var bp=toHeaderPairs(base);for(var i=0;i<bp.length;i++)h.append(bp[i][0],bp[i][1]);var ep=toHeaderPairs(extra);if(ep.length>0){h=new Headers(h);var seen={};for(var j=0;j<ep.length;j++){var k=ep[j][0].toLowerCase();if(!seen[k]){seen[k]=1;h.delete(ep[j][0]);}h.append(ep[j][0],ep[j][1]);}}return toHeaderPairs(h);}` +
					`function onProxyMessage(ev){var msg=ev&&ev.data;if(!msg||typeof msg.id!=='number')return;var entry=pending.get(msg.id);if(!entry)return;pending.delete(msg.id);if(entry.cleanup)entry.cleanup();if(msg.error){entry.reject(new TypeError(String(msg.error)));return;}var status=typeof msg.status==='number'?msg.status:200;var isNull=status===101||status===204||status===205||status===304;var res=new Response(isNull?null:msg.body,{status:status,statusText:msg.statusText||'',headers:msg.headers||[]});if(msg.url){try{Object.defineProperty(res,'url',{value:String(msg.url),configurable:true});}catch(_){}}entry.resolve(res);}` +
					`function sendMsg(msg,transfers){if(proxyPort){if(transfers&&transfers.length)proxyPort.postMessage(msg,transfers);else proxyPort.postMessage(msg);}else{queued.push([msg,transfers]);}}` +
					`function onInitMessage(ev){var d=ev&&ev.data;if(!d||d.${FETCH_PORT_MSG_KEY}!==true)return;if(typeof ev.stopImmediatePropagation==='function')ev.stopImmediatePropagation();var port=(ev.ports&&ev.ports[0])||d.port;if(!port)return;proxyPort=port;proxyPort.onmessage=onProxyMessage;if(typeof proxyPort.start==='function')proxyPort.start();self.removeEventListener('message',onInitMessage);for(var i=0;i<queued.length;i++){var item=queued[i];if(item[1]&&item[1].length)proxyPort.postMessage(item[0],item[1]);else proxyPort.postMessage(item[0]);}queued.length=0;}` +
					`self.addEventListener('message',onInitMessage);` +
					`function proxiedFetch(input,init){` +
					`var isReq=typeof Request!=='undefined'&&input instanceof Request;` +
					`var rawUrl=isReq?input.url:(typeof input==='string'?input:(input&&typeof input.href==='string'?input.href:String(input)));` +
					`if(isLocalUrl(rawUrl))return nativeFetch(input,init);` +
					`var resolved=resolveGuestUrl(rawUrl);` +
					`if(isLocalUrl(resolved))return nativeFetch(input,init);` +
					`var signal=(init&&init.signal)||(isReq?input.signal:null);` +
					`if(signal&&signal.aborted){return Promise.reject(typeof DOMException==='function'?new DOMException('The operation was aborted.','AbortError'):new Error('The operation was aborted.'));}` +
					`var method=String((init&&init.method)||(isReq?input.method:'GET')||'GET').toUpperCase();` +
					`var headers=init&&init.headers?(isReq?mergeHeaders(input.headers,init.headers):toHeaderPairs(init.headers)):(isReq?toHeaderPairs(input.headers):[]);` +
					`var rawBody=init&&init.body!==undefined?init.body:undefined;` +
					`var bodyPromise;` +
					`if(method==='GET'||method==='HEAD'){bodyPromise=Promise.resolve(null);}` +
					`else if(rawBody===undefined||rawBody===null){bodyPromise=isReq&&typeof input.arrayBuffer==='function'?input.arrayBuffer().then(function(b){return b.byteLength?b:null;}):Promise.resolve(null);}` +
					`else if(typeof rawBody==='string'){bodyPromise=Promise.resolve(rawBody);}` +
					`else if(rawBody instanceof ArrayBuffer){bodyPromise=Promise.resolve(rawBody.slice(0));}` +
					`else if(ArrayBuffer.isView(rawBody)){bodyPromise=Promise.resolve(rawBody.buffer.slice(rawBody.byteOffset,rawBody.byteOffset+rawBody.byteLength));}` +
					`else if(typeof Blob!=='undefined'&&rawBody instanceof Blob){bodyPromise=rawBody.arrayBuffer();}` +
					`else if(typeof URLSearchParams!=='undefined'&&rawBody instanceof URLSearchParams){bodyPromise=Promise.resolve(rawBody.toString());}` +
					`else if(typeof Response!=='undefined'){bodyPromise=new Response(rawBody).arrayBuffer();}` +
					`else{bodyPromise=Promise.resolve(rawBody);}` +
					`return bodyPromise.then(function(body){return new Promise(function(resolve,reject){` +
					`var id=nextId++;var cleanup=null;` +
					`if(signal&&typeof signal.addEventListener==='function'){` +
					`if(signal.aborted){reject(typeof DOMException==='function'?new DOMException('The operation was aborted.','AbortError'):new Error('The operation was aborted.'));return;}` +
					`var onAbort=function(){var e=pending.get(id);if(!e)return;pending.delete(id);reject(typeof DOMException==='function'?new DOMException('The operation was aborted.','AbortError'):new Error('The operation was aborted.'));};` +
					`signal.addEventListener('abort',onAbort,{once:true});` +
					`cleanup=function(){try{signal.removeEventListener('abort',onAbort);}catch(_){}};` +
					`}` +
					`pending.set(id,{resolve:resolve,reject:reject,cleanup:cleanup});` +
					`var transfers=body instanceof ArrayBuffer?[body]:null;` +
					`sendMsg({id:id,url:resolved,method:method,headers:headers,body:body},transfers);` +
					`});});` +
					`}` +
					`self.fetch=proxiedFetch;` +
					`}catch(_){}})();\n`
				);
			};

			class NativeNestedWorkerWrapper extends EventTarget {
				readonly scriptURL: string;
				readonly name: string;
				private nativeWorker: Worker | null = null;
				private readonly ownedBlobUrls: string[] = [];
				private pendingPosts: Array<{
					data: unknown;
					transfer?: unknown;
				}> = [];
				private fetchProxyPort: MessagePort | null = null;
				private readonly bridgedPorts = new Map<
					VirtualMessagePort,
					MessagePort
				>();
				private readonly nativeToVirtualPorts = new Map<
					MessagePort,
					VirtualMessagePort
				>();
				private readonly errorListeners =
					new Set<EventListenerOrEventListenerObject>();
				private terminated = false;
				private onmessageHandler: ((ev: MessageEvent) => void) | null = null;
				private onmessageerrorHandler: ((ev: MessageEvent) => void) | null =
					null;
				private onerrorHandler: ((ev: ErrorEvent) => void) | null = null;

				constructor(
					scriptURL: string,
					blobOrLoader:
						| Blob
						| (() => Promise<{ entryBlob: Blob; extraBlobUrls: string[] }>),
					workerOptions?: VirtualWorkerOptions,
					fetchFn?: typeof fetch,
					creatorUrl?: string,
				) {
					super();
					this.scriptURL = scriptURL;
					this.name = workerOptions?.name ?? '';
					if (typeof blobOrLoader === 'function') {
						Promise.resolve()
							.then(() => blobOrLoader())
							.then(({ entryBlob, extraBlobUrls }) => {
								for (const u of extraBlobUrls) {
									this.ownedBlobUrls.push(u);
								}
								if (this.terminated) {
									this.revokeOwnedBlobUrls();
									return;
								}
								try {
									this.startNativeWorker(
										entryBlob,
										workerOptions,
										fetchFn,
										creatorUrl,
									);
									const queued = this.pendingPosts.splice(0);
									for (const item of queued) {
										if (this.terminated) break;
										this.deliverPostMessage(item.data, item.transfer);
									}
								} catch (err) {
									this.emitErrorEvent(err);
								}
							})
							.catch((err) => {
								if (this.terminated) return;
								this.emitErrorEvent(err);
							});
					} else {
						this.startNativeWorker(
							blobOrLoader,
							workerOptions,
							fetchFn,
							creatorUrl,
						);
					}
				}

				private startNativeWorker(
					blob: Blob,
					workerOptions?: VirtualWorkerOptions,
					fetchFn?: typeof fetch,
					creatorUrl?: string,
				): void {
					const useFetchProxy =
						typeof fetchFn === 'function' &&
						typeof MessageChannel === 'function';
					const fetchShim = useFetchProxy
						? buildNestedWorkerFetchShim(creatorUrl || origin)
						: '';
					const unhandledRejectionShim = `(function(){try{if(typeof self!=='undefined'&&typeof self.addEventListener==='function'){self.addEventListener('unhandledrejection',function(e){if(typeof console!=='undefined'&&typeof console.error==='function'){console.error('[NativeNestedWorker] unhandled rejection:',e&&e.reason);}});}}catch(_){}})();\n`;
					const workerBlob =
						workerOptions?.type === 'module'
							? fetchShim
								? new Blob([fetchShim, blob], {
										type: blob.type || 'text/javascript',
									})
								: blob
							: new Blob(
									[
										fetchShim
											? unhandledRejectionShim + fetchShim
											: unhandledRejectionShim,
										blob,
									],
									{ type: blob.type || 'text/javascript' },
								);
					const nativeBlobUrl = URL.createObjectURL(workerBlob);
					this.ownedBlobUrls.push(nativeBlobUrl);
					const nativeOpts: WorkerOptions = {};
					if (workerOptions?.type === 'module') nativeOpts.type = 'module';
					if (workerOptions?.name) nativeOpts.name = workerOptions.name;
					const worker = new Worker(nativeBlobUrl, nativeOpts);
					this.nativeWorker = worker;
					if (useFetchProxy && fetchFn) {
						const ch = new MessageChannel();
						this.fetchProxyPort = ch.port1;
						const port = ch.port1;
						port.onmessage = (ev) => {
							if (this.terminated) return;
							const msg = ev?.data as
								| {
										id?: number;
										url?: string;
										method?: string;
										headers?: Array<[string, string]>;
										body?: BodyInit | null;
								  }
								| undefined;
							if (!msg || typeof msg.id !== 'number') return;
							const id = msg.id;
							const base = creatorUrl || origin;
							let resolvedUrl = String(msg.url ?? '');
							try {
								resolvedUrl = new URL(resolvedUrl, base).href;
							} catch {
								// Keep raw URL string if URL resolution fails.
							}
							const method = String(msg.method || 'GET').toUpperCase();
							const init: RequestInit = { method };
							if (Array.isArray(msg.headers) && msg.headers.length > 0) {
								init.headers = msg.headers;
							}
							if (
								msg.body !== null &&
								msg.body !== undefined &&
								method !== 'GET' &&
								method !== 'HEAD'
							) {
								init.body = msg.body;
							}
							Promise.resolve()
								.then(() => fetchFn(resolvedUrl, init))
								.then(async (res) => {
									if (this.terminated) return;
									const body = NULL_BODY_STATUSES.has(res.status)
										? null
										: await res.arrayBuffer();
									if (this.terminated) return;
									const headers: Array<[string, string]> = [];
									res.headers.forEach((value, key) => {
										headers.push([key, value]);
									});
									const responsePayload = {
										id,
										ok: res.ok,
										status: res.status,
										statusText: res.statusText,
										url: res.url || resolvedUrl,
										headers,
										body,
									};
									if (body instanceof ArrayBuffer) {
										port.postMessage(responsePayload, [body]);
									} else {
										port.postMessage(responsePayload);
									}
								})
								.catch((err) => {
									if (this.terminated) return;
									try {
										port.postMessage({
											id,
											error: err instanceof Error ? err.message : String(err),
										});
									} catch {
										// Port may already be closed.
									}
								});
						};
						port.start();
						worker.postMessage({ [FETCH_PORT_MSG_KEY]: true, port: ch.port2 }, [
							ch.port2,
						]);
					}
					worker.onmessage = (ev) => {
						if (this.terminated) return;
						const data = rewriteNativeToVirtual(
							ev.data,
							this.bridgedPorts,
							this.nativeToVirtualPorts,
						);
						const bridgedPorts = ev.ports
							? Array.from(ev.ports, (port) =>
									isNativeMessagePort(port)
										? bridgeNativePortToVirtual(
												port,
												this.bridgedPorts,
												this.nativeToVirtualPorts,
											)
										: port,
								)
							: [];
						const msgEvent = new MessageEvent('message', {
							data,
							origin: ev.origin,
							lastEventId: ev.lastEventId,
							ports: [],
						});
						if (bridgedPorts.length > 0) {
							Object.defineProperty(msgEvent, 'ports', {
								value: Object.freeze(bridgedPorts),
								enumerable: true,
								configurable: true,
							});
						}
						this.dispatchEvent(msgEvent);
					};
					worker.onmessageerror = (ev) => {
						if (this.terminated) return;
						this.dispatchEvent(
							new MessageEvent('messageerror', {
								data: ev.data,
								origin: ev.origin,
							}),
						);
					};
					worker.onerror = (ev) => {
						if (this.terminated) return;
						const errorEvent = new ErrorEvent('error', {
							message: ev.message,
							filename: ev.filename || this.scriptURL,
							lineno: ev.lineno,
							colno: ev.colno,
							error: ev.error,
						});
						this.dispatchErrorEvent(errorEvent, ev.message || ev.error);
					};
				}

				private emitErrorEvent(err: unknown): void {
					const message = err instanceof Error ? err.message : String(err);
					const errorEvent = new ErrorEvent('error', {
						message,
						filename: this.scriptURL,
						error: err,
					});
					this.dispatchErrorEvent(errorEvent, err);
				}

				private dispatchErrorEvent(
					errorEvent: ErrorEvent,
					rawError: unknown,
				): void {
					const hadHandler =
						this.onerrorHandler !== null || this.errorListeners.size > 0;
					this.dispatchEvent(errorEvent);
					if (
						!hadHandler &&
						typeof console !== 'undefined' &&
						typeof console.error === 'function'
					) {
						console.error(
							`[NativeNestedWorker] unhandled worker error (${this.scriptURL}):`,
							rawError || errorEvent,
						);
					}
				}

				private revokeOwnedBlobUrls(): void {
					const urls = this.ownedBlobUrls.splice(0);
					for (const u of urls) {
						try {
							URL.revokeObjectURL(u);
						} catch {
							// Ignore revoke errors.
						}
					}
				}

				override addEventListener(
					type: string,
					listener: EventListenerOrEventListenerObject | null,
					options?: boolean | AddEventListenerOptions,
				): void {
					if (type === 'error' && listener) {
						this.errorListeners.add(listener);
					}
					super.addEventListener(type, listener, options);
				}

				override removeEventListener(
					type: string,
					listener: EventListenerOrEventListenerObject | null,
					options?: boolean | EventListenerOptions,
				): void {
					if (type === 'error' && listener) {
						this.errorListeners.delete(listener);
					}
					super.removeEventListener(type, listener, options);
				}

				get onmessage(): ((ev: MessageEvent) => void) | null {
					return this.onmessageHandler;
				}
				set onmessage(fn: ((ev: MessageEvent) => void) | null) {
					if (this.onmessageHandler) {
						this.removeEventListener(
							'message',
							this.onmessageHandler as EventListener,
						);
					}
					this.onmessageHandler = typeof fn === 'function' ? fn : null;
					if (this.onmessageHandler) {
						this.addEventListener(
							'message',
							this.onmessageHandler as EventListener,
						);
					}
				}

				get onmessageerror(): ((ev: MessageEvent) => void) | null {
					return this.onmessageerrorHandler;
				}
				set onmessageerror(fn: ((ev: MessageEvent) => void) | null) {
					if (this.onmessageerrorHandler) {
						this.removeEventListener(
							'messageerror',
							this.onmessageerrorHandler as EventListener,
						);
					}
					this.onmessageerrorHandler = typeof fn === 'function' ? fn : null;
					if (this.onmessageerrorHandler) {
						this.addEventListener(
							'messageerror',
							this.onmessageerrorHandler as EventListener,
						);
					}
				}

				get onerror(): ((ev: ErrorEvent) => void) | null {
					return this.onerrorHandler;
				}
				set onerror(fn: ((ev: ErrorEvent) => void) | null) {
					if (this.onerrorHandler) {
						this.removeEventListener(
							'error',
							this.onerrorHandler as EventListener,
						);
					}
					this.onerrorHandler = typeof fn === 'function' ? fn : null;
					if (this.onerrorHandler) {
						this.addEventListener(
							'error',
							this.onerrorHandler as EventListener,
						);
					}
				}

				postMessage(data: unknown, transfer?: unknown): void {
					if (this.terminated) return;
					if (!this.nativeWorker) {
						this.pendingPosts.push({ data, transfer });
						return;
					}
					this.deliverPostMessage(data, transfer);
				}

				private deliverPostMessage(data: unknown, transfer?: unknown): void {
					const worker = this.nativeWorker;
					if (this.terminated || !worker) return;
					const nativeTransfers: Transferable[] = [];
					const payload = rewriteVirtualToNative(
						data,
						this.bridgedPorts,
						this.nativeToVirtualPorts,
						nativeTransfers,
					);
					const rawList = Array.isArray(transfer)
						? transfer
						: transfer &&
							  typeof transfer === 'object' &&
							  Array.isArray((transfer as { transfer?: unknown[] }).transfer)
							? ((transfer as { transfer: unknown[] }).transfer ?? [])
							: [];
					for (const item of rawList) {
						if (isVirtualPortLike(item)) {
							bridgeVirtualPortToNative(
								item,
								this.bridgedPorts,
								this.nativeToVirtualPorts,
								nativeTransfers,
							);
						} else if (isWorkerOffscreenCanvasLike(item)) {
							const native = item.getNativeOffscreen();
							if (
								native &&
								typeof native === 'object' &&
								!nativeTransfers.includes(native as Transferable)
							) {
								nativeTransfers.push(native as Transferable);
							}
						} else if (item && typeof item === 'object') {
							if (!nativeTransfers.includes(item as Transferable)) {
								nativeTransfers.push(item as Transferable);
							}
						}
					}
					if (nativeTransfers.length > 0) {
						worker.postMessage(payload, nativeTransfers);
						markTransferredPorts(nativeTransfers);
					} else {
						worker.postMessage(payload);
					}
				}

				terminate(): void {
					if (this.terminated) return;
					this.terminated = true;
					this.pendingPosts.length = 0;
					activeWorkers?.delete(this as unknown as VirtualWorker);
					if (this.fetchProxyPort) {
						try {
							this.fetchProxyPort.onmessage = null;
							this.fetchProxyPort.close();
						} catch {
							// Ignore close errors during teardown.
						}
						this.fetchProxyPort = null;
					}
					this.bridgedPorts.clear();
					this.nativeToVirtualPorts.clear();
					this.errorListeners.clear();
					const worker = this.nativeWorker;
					this.nativeWorker = null;
					try {
						worker?.terminate();
					} finally {
						this.revokeOwnedBlobUrls();
					}
				}
			}

			const buildHttpModuleWorkerBlobs = async (
				entryUrl: string,
				loader: (url: string) => string | Promise<string>,
			): Promise<{ entryBlob: Blob; extraBlobUrls: string[] }> => {
				const sources = new Map<string, string>();
				const queue: string[] = [entryUrl];
				while (queue.length > 0) {
					const targetUrl = queue.shift()!;
					if (sources.has(targetUrl)) continue;
					if (sources.size >= MAX_NATIVE_MODULE_WORKER_GRAPH) {
						break;
					}
					const source = await loader(targetUrl);
					sources.set(targetUrl, source);
					const deps = discoverModuleWorkerDependencies(source, targetUrl);
					for (const depUrl of deps) {
						if (!sources.has(depUrl)) {
							queue.push(depUrl);
						}
					}
				}

				const blobUrlsByModuleUrl = new Map<string, string>();
				const extraBlobUrls: string[] = [];
				const visiting = new Set<string>();

				const materialize = (modUrl: string): Blob => {
					const rawSource = sources.get(modUrl) ?? '';
					visiting.add(modUrl);
					const rewritten = rewriteModuleWorkerSpecifiers(
						rawSource,
						modUrl,
						(specifier, importerUrl) => {
							let resolvedHref: string;
							try {
								const parsed = new URL(specifier, importerUrl);
								if (
									parsed.protocol !== 'http:' &&
									parsed.protocol !== 'https:'
								) {
									return null;
								}
								resolvedHref = parsed.href;
							} catch {
								return null;
							}
							if (!sources.has(resolvedHref) || visiting.has(resolvedHref)) {
								return null;
							}
							let depBlobUrl = blobUrlsByModuleUrl.get(resolvedHref);
							if (!depBlobUrl) {
								const depBlob = materialize(resolvedHref);
								depBlobUrl = URL.createObjectURL(depBlob);
								blobUrlsByModuleUrl.set(resolvedHref, depBlobUrl);
								extraBlobUrls.push(depBlobUrl);
							}
							return depBlobUrl;
						},
					);
					visiting.delete(modUrl);
					return new Blob([rewritten], { type: 'text/javascript' });
				};

				try {
					const entryBlob = materialize(entryUrl);
					return { entryBlob, extraBlobUrls };
				} catch (err) {
					for (const u of extraBlobUrls) {
						try {
							URL.revokeObjectURL(u);
						} catch {
							// Ignore revoke errors on cleanup.
						}
					}
					throw err;
				}
			};

			class ScopedWorker extends VirtualWorker {
				constructor(
					scriptURL: string | URL,
					workerOptions?: VirtualWorkerOptions,
				) {
					const urlStr = String(scriptURL);
					const baseScriptLoader =
						workerOptions?.scriptLoader ?? defaultScriptLoader;
					if (
						canUseNativeNestedWorker &&
						urlStr.trim().toLowerCase().startsWith('blob:')
					) {
						const resolveBlob =
							workerOptions?.resolveBlobUrl ?? options.resolveBlobUrl;
						const blob = resolveBlob?.(urlStr);
						if (blob) {
							try {
								const wrapper = new NativeNestedWorkerWrapper(
									urlStr,
									blob,
									workerOptions,
									workerOptions?.fetchFn ?? options.fetchFn,
									getCurrentUrl(),
								);
								if (!activeWorkers) activeWorkers = new Set();
								activeWorkers.add(wrapper as unknown as VirtualWorker);
								return wrapper as unknown as ScopedWorker;
							} catch (err) {
								if (
									typeof console !== 'undefined' &&
									typeof console.error === 'function'
								) {
									console.error(
										`[ScopedWorker] native nested Worker failed for ${urlStr}, falling back to VirtualWorker:`,
										err,
									);
								}
								// Fall back to VirtualWorker when native nested Worker is blocked.
							}
						}
					}
					if (
						canUseNativeNestedWorker &&
						workerOptions?.type === 'module' &&
						!workerOptions?.executor &&
						workerOptions?.scriptSource === undefined &&
						typeof baseScriptLoader === 'function'
					) {
						const creatorOrigin = workerOptions?.origin ?? origin;
						let resolvedUrl: URL | null = null;
						try {
							resolvedUrl = new URL(urlStr, getCurrentUrl());
						} catch {
							// Invalid URL falls through to VirtualWorker.
						}
						if (
							resolvedUrl &&
							(resolvedUrl.protocol === 'http:' ||
								resolvedUrl.protocol === 'https:')
						) {
							if (resolvedUrl.origin !== creatorOrigin) {
								const err =
									typeof DOMException === 'function'
										? new DOMException(
												`Failed to construct 'Worker': Script at '${resolvedUrl.href}' cannot be accessed from origin '${creatorOrigin}'.`,
												'SecurityError',
											)
										: Object.assign(
												new Error(
													`Failed to construct 'Worker': Script at '${resolvedUrl.href}' cannot be accessed from origin '${creatorOrigin}'.`,
												),
												{ name: 'SecurityError' },
											);
								throw err;
							}
							try {
								const entryHref = resolvedUrl.href;
								const wrapper = new NativeNestedWorkerWrapper(
									entryHref,
									() => buildHttpModuleWorkerBlobs(entryHref, baseScriptLoader),
									workerOptions,
									workerOptions?.fetchFn ?? options.fetchFn,
									entryHref,
								);
								if (!activeWorkers) activeWorkers = new Set();
								activeWorkers.add(wrapper as unknown as VirtualWorker);
								return wrapper as unknown as ScopedWorker;
							} catch (err) {
								if (
									typeof console !== 'undefined' &&
									typeof console.error === 'function'
								) {
									console.error(
										`[ScopedWorker] native nested module Worker failed for ${urlStr}, falling back to VirtualWorker:`,
										err,
									);
								}
								// Fall back to VirtualWorker when native nested module Worker is blocked.
							}
						}
					}
					const baseSyncScriptLoader =
						workerOptions?.syncScriptLoader ?? options.syncScriptLoader;
					let effectiveScriptLoader = baseScriptLoader;
					let effectiveSyncScriptLoader = baseSyncScriptLoader;
					const isHttpClassic =
						workerOptions?.type !== 'module' &&
						!workerOptions?.scriptSource &&
						typeof baseScriptLoader === 'function' &&
						typeof baseSyncScriptLoader !== 'function';
					if (isHttpClassic) {
						let isHttpUrl: boolean;
						try {
							const parsed = new URL(urlStr, getCurrentUrl());
							isHttpUrl =
								parsed.protocol === 'http:' || parsed.protocol === 'https:';
						} catch {
							isHttpUrl = false;
						}
						if (isHttpUrl) {
							const prefetchedChunks = new Map<string, string>();
							effectiveScriptLoader = async (
								targetUrl: string,
							): Promise<string> => {
								const source = await baseScriptLoader(targetUrl);
								if (
									typeof source === 'string' &&
									source.includes('importScripts')
								) {
									const chunkUrls = discoverClassicWorkerImportScripts(
										source,
										targetUrl,
									);
									if (chunkUrls.length > 0) {
										await Promise.all(
											chunkUrls.map(async (chunkUrl) => {
												try {
													const chunkSource = await baseScriptLoader(chunkUrl);
													if (typeof chunkSource === 'string') {
														prefetchedChunks.set(chunkUrl, chunkSource);
													}
												} catch {
													// Best-effort prefetch; missing chunk throws NetworkError if actually imported.
												}
											}),
										);
									}
								}
								return source;
							};
							effectiveSyncScriptLoader = (resolvedUrl: string): string => {
								const cached = prefetchedChunks.get(resolvedUrl);
								if (cached !== undefined) return cached;
								const err = new Error(
									`loader is asynchronous and script was not pre-fetched`,
								);
								err.name = 'NetworkError';
								throw err;
							};
						}
					}
					super(scriptURL, {
						...workerOptions,
						origin: workerOptions?.origin ?? origin,
						scriptLoader: effectiveScriptLoader,
						syncScriptLoader: effectiveSyncScriptLoader,
						resolveBlobUrl:
							workerOptions?.resolveBlobUrl ?? options.resolveBlobUrl,
						navigatorSnapshot:
							workerOptions?.navigatorSnapshot ??
							options.getNavigatorSnapshot?.(),
						fetchFn: workerOptions?.fetchFn ?? options.fetchFn,
					});
					if (!activeWorkers) activeWorkers = new Set();
					activeWorkers.add(this);
				}

				override terminate(): void {
					activeWorkers?.delete(this);
					VirtualWorker.prototype.terminate.call(this);
				}
			}
			markNativePrototype(ScopedWorker, 'Worker');
			return ScopedWorker;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'SharedWorker',
		() => {
			const defaultScriptLoader = getDefaultScriptLoader();
			class ScopedSharedWorker extends VirtualSharedWorker {
				constructor(
					scriptURL: string | URL,
					workerOptions?: VirtualSharedWorkerOptions & {
						resolveBlobUrl?: (url: string) => Blob | undefined;
						navigatorSnapshot?: Record<string, unknown>;
						fetchFn?: typeof fetch;
					},
				) {
					const registry =
						workerOptions?.registry ??
						options.sharedWorkerRegistry ??
						(ownedSharedWorkerRegistry ??= new SharedWorkerRegistry());
					const forwardedOptions = {
						...workerOptions,
						origin: workerOptions?.origin ?? origin,
						registry,
						scriptLoader: workerOptions?.scriptLoader ?? defaultScriptLoader,
						resolveBlobUrl:
							workerOptions?.resolveBlobUrl ?? options.resolveBlobUrl,
						navigatorSnapshot:
							workerOptions?.navigatorSnapshot ??
							options.getNavigatorSnapshot?.(),
						fetchFn: workerOptions?.fetchFn ?? options.fetchFn,
					};
					super(scriptURL, forwardedOptions as VirtualSharedWorkerOptions);
				}
			}
			markNativePrototype(ScopedSharedWorker, 'SharedWorker');
			return ScopedSharedWorker;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'MessageChannel',
		() => {
			markNativePrototype(VirtualMessageChannel, 'MessageChannel');
			return VirtualMessageChannel;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'MessagePort',
		() => {
			markNativePrototype(VirtualMessagePort, 'MessagePort');
			return VirtualMessagePort;
		},
		installed,
	);

	// WebAudio APIs
	defineLazyProperty(target, 'AudioContext', getAudioContextCtor, installed);
	defineLazyProperty(
		target,
		'webkitAudioContext',
		getAudioContextCtor,
		installed,
	);
	defineLazyProperty(
		target,
		'OfflineAudioContext',
		() => {
			markNativePrototype(VirtualOfflineAudioContext, 'OfflineAudioContext');
			return VirtualOfflineAudioContext;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'AudioBuffer',
		() => {
			markNativePrototype(VirtualAudioBuffer, 'AudioBuffer');
			return VirtualAudioBuffer;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'GainNode',
		() => {
			markNativePrototype(VirtualGainNode, 'GainNode');
			return VirtualGainNode;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'OscillatorNode',
		() => {
			markNativePrototype(VirtualOscillatorNode, 'OscillatorNode');
			return VirtualOscillatorNode;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'AnalyserNode',
		() => {
			markNativePrototype(VirtualAnalyserNode, 'AnalyserNode');
			return VirtualAnalyserNode;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'BiquadFilterNode',
		() => {
			markNativePrototype(VirtualBiquadFilterNode, 'BiquadFilterNode');
			return VirtualBiquadFilterNode;
		},
		installed,
	);

	// WebRTC and MediaStream APIs
	defineLazyProperty(
		target,
		'RTCPeerConnection',
		() => {
			class ScopedRTCPeerConnection extends VirtualRTCPeerConnection {
				constructor(configuration?: VirtualRTCConfiguration) {
					const signalingContext =
						configuration?.signalingContext ??
						options.signalingContext ??
						(ownedSignalingContext ??= new VirtualRTCSignalingContext());
					super({
						...configuration,
						signalingContext,
					});
					if (!activePeerConnections) activePeerConnections = new Set();
					activePeerConnections.add(this);
				}

				override close(): void {
					activePeerConnections?.delete(this);
					VirtualRTCPeerConnection.prototype.close.call(this);
				}
			}
			markNativePrototype(ScopedRTCPeerConnection, 'RTCPeerConnection');
			return ScopedRTCPeerConnection;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'RTCSessionDescription',
		() => {
			markNativePrototype(
				VirtualRTCSessionDescription,
				'RTCSessionDescription',
			);
			return VirtualRTCSessionDescription;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'RTCIceCandidate',
		() => {
			markNativePrototype(VirtualRTCIceCandidate, 'RTCIceCandidate');
			return VirtualRTCIceCandidate;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'RTCDataChannel',
		() => {
			markNativePrototype(VirtualRTCDataChannel, 'RTCDataChannel');
			return VirtualRTCDataChannel;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'MediaStream',
		() => {
			markNativePrototype(VirtualMediaStream, 'MediaStream');
			return VirtualMediaStream;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'MediaStreamTrack',
		() => {
			markNativePrototype(VirtualMediaStreamTrack, 'MediaStreamTrack');
			return VirtualMediaStreamTrack;
		},
		installed,
	);

	// Navigator extensions (permissions, locks)
	const nav = target.navigator;
	if (nav !== null && typeof nav === 'object') {
		const navObj = nav as Record<string, unknown>;
		defineLazyProperty(
			navObj,
			'permissions',
			() => {
				markNativePrototype(VirtualPermissions, 'Permissions');
				return new VirtualPermissions(origin, {
					initialStates: options.initialPermissions,
				});
			},
			installed,
		);
		defineLazyProperty(
			navObj,
			'locks',
			() => {
				markNativePrototype(VirtualLockManager, 'LockManager');
				return new VirtualLockManager(origin, {
					registry: options.lockRegistry,
				});
			},
			installed,
		);
	}

	return {
		dispose(): void {
			if (disposed) return;
			disposed = true;

			if (activeWorkers) {
				for (const worker of Array.from(activeWorkers)) {
					try {
						worker.terminate();
					} catch {
						// Ignore worker termination errors during teardown.
					}
				}
				activeWorkers.clear();
				activeWorkers = null;
			}

			if (ownedSharedWorkerRegistry) {
				try {
					ownedSharedWorkerRegistry.terminateAll();
				} catch {
					// Ignore shared worker termination errors during teardown.
				}
				ownedSharedWorkerRegistry = null;
			}

			if (activeAudioContexts) {
				for (const ctx of Array.from(activeAudioContexts)) {
					ctx.close().catch(() => {});
				}
				activeAudioContexts.clear();
				activeAudioContexts = null;
			}

			if (activePeerConnections) {
				for (const pc of Array.from(activePeerConnections)) {
					try {
						pc.close();
					} catch {
						// Ignore peer connection close errors during teardown.
					}
				}
				activePeerConnections.clear();
				activePeerConnections = null;
			}

			ownedSignalingContext = null;

			for (let i = installed.length - 1; i >= 0; i--) {
				const { obj, key, previous } = installed[i];
				try {
					if (previous) {
						Object.defineProperty(obj, key, previous);
					} else {
						delete obj[key];
					}
				} catch {
					// Ignore non-configurable properties during teardown.
				}
			}
			installed.length = 0;
		},
	};
}
