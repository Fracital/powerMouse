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
			class ScopedWorker extends VirtualWorker {
				constructor(
					scriptURL: string | URL,
					workerOptions?: VirtualWorkerOptions,
				) {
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
