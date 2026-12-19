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
			return new VirtualNavigation(getCurrentUrl());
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

			const isVirtualPortLike = (
				val: unknown,
			): val is {
				postMessage: (data: unknown, transfer?: unknown[]) => void;
				start?: () => void;
				addEventListener?: (
					type: string,
					listener: (ev: { data?: unknown }) => void,
				) => void;
				onmessage?: ((ev: { data?: unknown }) => void) | null;
			} => {
				if (!val || typeof val !== 'object') return false;
				if (typeof MessagePort !== 'undefined' && val instanceof MessagePort) {
					return false;
				}
				const rec = val as Record<string, unknown>;
				return (
					typeof rec.postMessage === 'function' &&
					typeof rec.addEventListener === 'function' &&
					typeof rec.start === 'function' &&
					'_peer' in rec
				);
			};

			const bridgeVirtualPortToNative = (
				vPort: ReturnType<typeof isVirtualPortLike> extends never
					? never
					: {
							postMessage: (data: unknown, transfer?: unknown[]) => void;
							start?: () => void;
							addEventListener?: (
								type: string,
								listener: (ev: { data?: unknown }) => void,
							) => void;
							onmessage?: ((ev: { data?: unknown }) => void) | null;
						},
				bridgedPorts: Map<object, MessagePort>,
				nativeTransfers: Transferable[],
			): MessagePort => {
				const existing = bridgedPorts.get(vPort as object);
				if (existing) return existing;
				const ch = new MessageChannel();
				ch.port1.onmessage = (ev) => {
					vPort.postMessage(ev.data);
				};
				ch.port1.start();
				vPort.addEventListener?.('message', (ev) => {
					ch.port1.postMessage(ev.data);
				});
				vPort.start?.();
				bridgedPorts.set(vPort as object, ch.port2);
				nativeTransfers.push(ch.port2);
				return ch.port2;
			};

			class NativeNestedWorkerWrapper extends EventTarget {
				readonly scriptURL: string;
				readonly name: string;
				private readonly nativeWorker: Worker;
				private readonly nativeBlobUrl: string;
				private readonly bridgedPorts = new Map<object, MessagePort>();
				private terminated = false;
				private onmessageHandler: ((ev: MessageEvent) => void) | null = null;
				private onmessageerrorHandler: ((ev: MessageEvent) => void) | null =
					null;
				private onerrorHandler: ((ev: ErrorEvent) => void) | null = null;

				constructor(
					scriptURL: string,
					blob: Blob,
					workerOptions?: VirtualWorkerOptions,
				) {
					super();
					this.scriptURL = scriptURL;
					this.name = workerOptions?.name ?? '';
					this.nativeBlobUrl = URL.createObjectURL(blob);
					const nativeOpts: WorkerOptions = {};
					if (workerOptions?.type === 'module') nativeOpts.type = 'module';
					if (workerOptions?.name) nativeOpts.name = workerOptions.name;
					this.nativeWorker = new Worker(this.nativeBlobUrl, nativeOpts);
					this.nativeWorker.onmessage = (ev) => {
						if (this.terminated) return;
						this.dispatchEvent(
							new MessageEvent('message', {
								data: ev.data,
								origin: ev.origin,
								lastEventId: ev.lastEventId,
								ports: ev.ports ? [...ev.ports] : [],
							}),
						);
					};
					this.nativeWorker.onmessageerror = (ev) => {
						if (this.terminated) return;
						this.dispatchEvent(
							new MessageEvent('messageerror', {
								data: ev.data,
								origin: ev.origin,
							}),
						);
					};
					this.nativeWorker.onerror = (ev) => {
						if (this.terminated) return;
						this.dispatchEvent(
							new ErrorEvent('error', {
								message: ev.message,
								filename: ev.filename || this.scriptURL,
								lineno: ev.lineno,
								colno: ev.colno,
								error: ev.error,
							}),
						);
					};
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
					const nativeTransfers: Transferable[] = [];
					const rewriteVal = (val: unknown): unknown => {
						if (isVirtualPortLike(val)) {
							return bridgeVirtualPortToNative(
								val,
								this.bridgedPorts,
								nativeTransfers,
							);
						}
						if (val && typeof val === 'object' && !Array.isArray(val)) {
							const proto = Object.getPrototypeOf(val);
							if (proto === Object.prototype || proto === null) {
								let changed = false;
								const copy: Record<string, unknown> = {};
								for (const [k, v] of Object.entries(
									val as Record<string, unknown>,
								)) {
									if (isVirtualPortLike(v)) {
										changed = true;
										copy[k] = bridgeVirtualPortToNative(
											v,
											this.bridgedPorts,
											nativeTransfers,
										);
									} else {
										copy[k] = v;
									}
								}
								return changed ? copy : val;
							}
						}
						return val;
					};
					const payload = rewriteVal(data);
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
								nativeTransfers,
							);
						} else if (item && typeof item === 'object') {
							if (!nativeTransfers.includes(item as Transferable)) {
								nativeTransfers.push(item as Transferable);
							}
						}
					}
					if (nativeTransfers.length > 0) {
						this.nativeWorker.postMessage(payload, nativeTransfers);
					} else {
						this.nativeWorker.postMessage(payload);
					}
				}

				terminate(): void {
					if (this.terminated) return;
					this.terminated = true;
					activeWorkers?.delete(this as unknown as VirtualWorker);
					this.bridgedPorts.clear();
					try {
						this.nativeWorker.terminate();
					} finally {
						try {
							URL.revokeObjectURL(this.nativeBlobUrl);
						} catch {
							// Ignore revoke errors.
						}
					}
				}
			}

			class ScopedWorker extends VirtualWorker {
				constructor(
					scriptURL: string | URL,
					workerOptions?: VirtualWorkerOptions,
				) {
					const urlStr = String(scriptURL);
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
								);
								if (!activeWorkers) activeWorkers = new Set();
								activeWorkers.add(wrapper as unknown as VirtualWorker);
								return wrapper as unknown as ScopedWorker;
							} catch {
								// Fall back to VirtualWorker when native nested Worker is blocked.
							}
						}
					}
					super(scriptURL, {
						...workerOptions,
						origin: workerOptions?.origin ?? origin,
						scriptLoader: workerOptions?.scriptLoader ?? defaultScriptLoader,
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
