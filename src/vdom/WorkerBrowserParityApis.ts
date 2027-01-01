// Lazy 1:1 Chromium and Firefox Web Platform API parity layer for Worker-DOM
// realms. Installs WebIDL base inheritance chains, singleton prototypes
// (Navigator, Location, History, Screen, Performance), missing constructors,
// window properties, event handler attributes, and prototype descriptors via
// lazy getters and compact descriptor tables for sub-millisecond boot time.

import { VirtualFontFaceSet } from './mdnCssomObservers';
import {
	markNative,
	markNativeObject,
	markNativePrototype,
} from './nativeSpoof';

const documentFontFaceSets = new WeakMap<object, VirtualFontFaceSet>();

export interface BrowserParityContext {
	readonly target: Record<string, unknown>;
	readonly currentUrl: () => string;
	readonly documentProxy?: Record<string, unknown>;
	readonly documentProto?: object;
	readonly nodeProto?: object;
	readonly elementProto?: object;
	readonly htmlElementProto?: object;
	readonly navigatorObj?: object;
	readonly locationObj?: object;
	readonly historyObj?: object;
	readonly screenObj?: object;
	readonly performanceObj?: object;
}

type AnyCtor = (abstract new (...args: unknown[]) => unknown) &
	Record<string, unknown> & { prototype: Record<string, unknown> };

// ---------------------------------------------------------------------------
// Low-overhead descriptor & prototype helpers
// ---------------------------------------------------------------------------

const PATCHED_PROTOS = new WeakSet<object>();
let cachedWinHandlerDescs: PropertyDescriptorMap | null = null;
let cachedWinStaticDescs: PropertyDescriptorMap | null = null;
let cachedHtmlDescs: PropertyDescriptorMap | null = null;
let cachedDocHandlerDescs: PropertyDescriptorMap | null = null;
const cachedTagDescs = new Map<string, PropertyDescriptorMap>();

function isPrototypeReceiver(self: unknown): boolean {
	if (!self || typeof self !== 'object') return false;
	if (!Object.prototype.hasOwnProperty.call(self, 'constructor')) return false;
	const ctor = (self as { constructor?: unknown }).constructor;
	return typeof ctor === 'function' && ctor.prototype === self;
}

function applyMissingDescriptors(
	obj: object,
	descs: PropertyDescriptorMap,
): void {
	let batch: PropertyDescriptorMap | null = null;
	for (const key in descs) {
		if (!Object.prototype.hasOwnProperty.call(descs, key)) continue;
		if (!Object.getOwnPropertyDescriptor(obj, key)) {
			if (batch === null) batch = {};
			batch[key] = descs[key];
		}
	}
	if (batch === null) return;
	try {
		Object.defineProperties(obj, batch);
	} catch {
		for (const key in batch) {
			if (!Object.prototype.hasOwnProperty.call(batch, key)) continue;
			defineIfMissing(obj, key, batch[key]);
		}
	}
}

function buildLazyDescriptor(
	obj: Record<string, unknown>,
	key: string,
	factory: () => unknown,
	enumerable = false,
): PropertyDescriptor {
	const get = markNative(function lazyGet(): unknown {
		const value = factory();
		try {
			Object.defineProperty(obj, key, {
				configurable: true,
				enumerable,
				writable: true,
				value,
			});
		} catch {
			// Keep accessor when target rejects redefinition.
		}
		return value;
	});

	const set = markNative(function lazySet(next: unknown): void {
		try {
			Object.defineProperty(obj, key, {
				configurable: true,
				enumerable,
				writable: true,
				value: next,
			});
		} catch {
			// Keep accessor when target rejects redefinition.
		}
	});

	return {
		configurable: true,
		enumerable,
		get,
		set,
	};
}

function defineLazyProperty(
	obj: Record<string, unknown>,
	key: string,
	factory: () => unknown,
	enumerable = false,
): void {
	const existing = Object.getOwnPropertyDescriptor(obj, key);
	if (existing && !existing.configurable) return;
	try {
		Object.defineProperty(
			obj,
			key,
			buildLazyDescriptor(obj, key, factory, enumerable),
		);
	} catch {
		// Skip non-configurable or proxy-restricted targets.
	}
}

function wrapOrDefineLazy(
	obj: Record<string, unknown>,
	key: string,
	repair: (existing: unknown) => unknown,
	fallbackFactory?: () => unknown,
	enumerable = false,
): void {
	const desc = Object.getOwnPropertyDescriptor(obj, key);
	if (!desc) {
		if (fallbackFactory) {
			defineLazyProperty(obj, key, fallbackFactory, enumerable);
		}
		return;
	}
	if (desc.get) {
		if (!desc.configurable) return;
		const origGet = desc.get;
		const origSet = desc.set;
		const wrappedGet = markNative(
			function wrappedLazyGet(this: unknown): unknown {
				const raw = origGet.call(this);
				const fixed = repair(raw);
				try {
					Object.defineProperty(obj, key, {
						configurable: true,
						enumerable: desc.enumerable,
						writable: true,
						value: fixed,
					});
				} catch {
					// Ignore if origGet installed a non-configurable property.
				}
				return fixed;
			},
			`get ${key}`,
			0,
		);
		const wrappedSet = origSet
			? markNative(
					function wrappedLazySet(this: unknown, v: unknown): void {
						origSet.call(this, v);
					},
					`set ${key}`,
					1,
				)
			: undefined;
		try {
			Object.defineProperty(obj, key, {
				configurable: true,
				enumerable: desc.enumerable,
				get: wrappedGet,
				set: wrappedSet,
			});
		} catch {
			// Skip when target rejects descriptor wrapping.
		}
		return;
	}
	if ('value' in desc) {
		const fixed = repair(desc.value);
		if (fixed !== desc.value && desc.configurable) {
			try {
				Object.defineProperty(obj, key, {
					configurable: true,
					enumerable: desc.enumerable,
					writable: true,
					value: fixed,
				});
			} catch {
				// Ignore read-only data property failures.
			}
		}
	}
}

function setProtoSafe(obj: object, proto: object | null): void {
	try {
		if (Object.getPrototypeOf(obj) !== proto) {
			Object.setPrototypeOf(obj, proto);
		}
	} catch {
		// Ignore exotic or non-extensible objects.
	}
}

function copyMissingOwnMembers(source: object, dest: object): void {
	for (const key of Reflect.ownKeys(source)) {
		if (
			key === 'constructor' ||
			key === 'prototype' ||
			key === Symbol.toStringTag
		) {
			continue;
		}
		if (Object.getOwnPropertyDescriptor(dest, key)) continue;
		const desc = Object.getOwnPropertyDescriptor(source, key);
		if (!desc) continue;
		try {
			Object.defineProperty(dest, key, desc);
		} catch {
			// Ignore non-configurable collisions.
		}
	}
}

function reparentCtorProto(
	ctor: unknown,
	name: string,
	parentCtor: unknown,
): void {
	if (typeof ctor !== 'function') return;
	const proto = (ctor as { prototype?: object }).prototype;
	const parentProto =
		typeof parentCtor === 'function'
			? (parentCtor as { prototype?: object }).prototype
			: undefined;
	if (proto && parentProto && Object.getPrototypeOf(proto) !== parentProto) {
		let cur = Object.getPrototypeOf(proto) as object | null;
		while (
			cur &&
			cur !== Object.prototype &&
			cur !== Function.prototype &&
			cur !== parentProto
		) {
			copyMissingOwnMembers(cur, proto);
			cur = Object.getPrototypeOf(cur) as object | null;
		}
		setProtoSafe(proto, parentProto);
	}
	markNativePrototype(ctor, name);
}

function defineIfMissing(
	obj: object,
	key: string | symbol,
	desc: PropertyDescriptor,
): void {
	if (Object.getOwnPropertyDescriptor(obj, key)) return;
	try {
		Object.defineProperty(obj, key, desc);
	} catch {
		// Skip non-extensible or proxy-restricted objects.
	}
}

function defineConstants(
	targetObj: object,
	entries: ReadonlyArray<readonly [string, number]>,
): void {
	for (const [name, value] of entries) {
		defineIfMissing(targetObj, name, {
			value,
			writable: false,
			enumerable: true,
			configurable: false,
		});
	}
}

function defineNativeMethod(
	proto: object,
	name: string,
	fn: (...args: any[]) => unknown,
	length = fn.length,
): void {
	if (Object.getOwnPropertyDescriptor(proto, name)) return;
	markNative(fn, name, length);
	defineIfMissing(proto, name, {
		value: fn,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

function createSafePropAccessorDesc(
	key: string,
	fallback: unknown | ((self: object) => unknown),
): PropertyDescriptor {
	const get = markNative(function propGet(this: unknown): unknown {
		// Prototype and detached receivers return undefined rather than throwing
		// Illegal invocation so frameworks or polyfills enumerating DOM prototypes
		// (e.g. Vue on Document.prototype.implementation) do not crash, while
		// still avoiding leaking live instance state onto the prototype.
		if (!this || typeof this !== 'object' || isPrototypeReceiver(this)) {
			return undefined;
		}
		const own = Object.getOwnPropertyDescriptor(this, key);
		if (own && 'value' in own) {
			return own.value;
		}
		return typeof fallback === 'function'
			? (fallback as (self: object) => unknown)(this)
			: fallback;
	});
	const set = markNative(function propSet(this: unknown, value: unknown): void {
		if (!this || typeof this !== 'object' || isPrototypeReceiver(this)) {
			throw new TypeError('Illegal invocation');
		}
		// Supports constructors that assign `this[key] = ...` via [[Set]].
		Object.defineProperty(this, key, {
			value,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	});
	return {
		get,
		set,
		enumerable: true,
		configurable: true,
	};
}

function defineSafePropAccessor(
	proto: object,
	key: string,
	fallback: unknown | ((self: object) => unknown),
): void {
	if (Object.getOwnPropertyDescriptor(proto, key)) return;
	defineIfMissing(proto, key, createSafePropAccessorDesc(key, fallback));
}

function defineSafeComputedAccessor(
	proto: object,
	key: string,
	compute: (self: object) => unknown,
): void {
	defineSafePropAccessor(proto, key, compute);
}

function createAttrAccessorDesc(
	attrName: string,
	kind: 'string' | 'boolean' | 'number' = 'string',
	defaultNum = 0,
): PropertyDescriptor {
	const get = markNative(function attrGet(this: {
		getAttribute?: (n: string) => string | null;
		hasAttribute?: (n: string) => boolean;
	}): unknown {
		if (isPrototypeReceiver(this)) {
			throw new TypeError('Illegal invocation');
		}
		if (kind === 'boolean') {
			return typeof this.hasAttribute === 'function'
				? this.hasAttribute(attrName)
				: false;
		}
		const raw =
			typeof this.getAttribute === 'function'
				? this.getAttribute(attrName)
				: null;
		if (kind === 'number') {
			if (raw === null) return defaultNum;
			const parsed = Number(raw);
			return Number.isFinite(parsed) ? parsed : defaultNum;
		}
		return raw ?? '';
	});
	const set = markNative(function attrSet(
		this: {
			setAttribute?: (n: string, v: string) => void;
			removeAttribute?: (n: string) => void;
		},
		value: unknown,
	): void {
		if (isPrototypeReceiver(this)) {
			throw new TypeError('Illegal invocation');
		}
		if (kind === 'boolean') {
			if (value) {
				this.setAttribute?.(attrName, '');
			} else {
				this.removeAttribute?.(attrName);
			}
			return;
		}
		this.setAttribute?.(attrName, String(value));
	});
	return {
		get,
		set,
		enumerable: true,
		configurable: true,
	};
}

function defineAttrAccessor(
	proto: object,
	propName: string,
	attrName: string,
	kind: 'string' | 'boolean' | 'number' = 'string',
	defaultNum = 0,
): void {
	if (Object.getOwnPropertyDescriptor(proto, propName)) return;
	defineIfMissing(
		proto,
		propName,
		createAttrAccessorDesc(attrName, kind, defaultNum),
	);
}

function mirrorDescriptors(
	sourceProto: object,
	destProto: object,
	keys: readonly string[],
): void {
	for (const key of keys) {
		if (Object.getOwnPropertyDescriptor(destProto, key)) continue;
		const srcDesc = Object.getOwnPropertyDescriptor(sourceProto, key);
		if (srcDesc) {
			try {
				Object.defineProperty(destProto, key, srcDesc);
			} catch {
				// Skip non-configurable targets.
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Event handler property tables
// ---------------------------------------------------------------------------

const GLOBAL_EVENT_HANDLERS: readonly string[] = [
	'onabort',
	'onbeforeinput',
	'onbeforematch',
	'onbeforetoggle',
	'onblur',
	'oncancel',
	'oncanplay',
	'oncanplaythrough',
	'onchange',
	'onclick',
	'onclose',
	'oncommand',
	'oncontentvisibilityautostatechange',
	'oncontextlost',
	'oncontextmenu',
	'oncontextrestored',
	'oncuechange',
	'ondblclick',
	'ondrag',
	'ondragend',
	'ondragenter',
	'ondragleave',
	'ondragover',
	'ondragstart',
	'ondrop',
	'ondurationchange',
	'onemptied',
	'onended',
	'onerror',
	'onfocus',
	'onformdata',
	'oninput',
	'oninvalid',
	'onkeydown',
	'onkeypress',
	'onkeyup',
	'onload',
	'onloadeddata',
	'onloadedmetadata',
	'onloadstart',
	'onmousedown',
	'onmouseenter',
	'onmouseleave',
	'onmousemove',
	'onmouseout',
	'onmouseover',
	'onmouseup',
	'onpause',
	'onplay',
	'onplaying',
	'onprogress',
	'onratechange',
	'onreset',
	'onresize',
	'onscroll',
	'onscrollend',
	'onsecuritypolicyviolation',
	'onseeked',
	'onseeking',
	'onselect',
	'onslotchange',
	'onstalled',
	'onsubmit',
	'onsuspend',
	'ontimeupdate',
	'ontoggle',
	'onvolumechange',
	'onwaiting',
	'onwebkitanimationend',
	'onwebkitanimationiteration',
	'onwebkitanimationstart',
	'onwebkittransitionend',
	'onwheel',
	'onauxclick',
	'ongotpointercapture',
	'onlostpointercapture',
	'onpointerdown',
	'onpointermove',
	'onpointerup',
	'onpointercancel',
	'onpointerover',
	'onpointerout',
	'onpointerenter',
	'onpointerleave',
	'onselectstart',
	'onselectionchange',
	'onanimationcancel',
	'onanimationend',
	'onanimationiteration',
	'onanimationstart',
	'ontransitionrun',
	'ontransitionstart',
	'ontransitionend',
	'ontransitioncancel',
	'onpointerrawupdate',
];

const WINDOW_ONLY_EVENT_HANDLERS: readonly string[] = [
	'onafterprint',
	'onbeforeprint',
	'onbeforeunload',
	'onhashchange',
	'onlanguagechange',
	'onmessage',
	'onmessageerror',
	'onoffline',
	'ononline',
	'onpagehide',
	'onpageshow',
	'onpopstate',
	'onrejectionhandled',
	'onstorage',
	'onunhandledrejection',
	'onunload',
	'ondevicemotion',
	'ondeviceorientation',
	'ondeviceorientationabsolute',
	'ongamepadconnected',
	'ongamepaddisconnected',
];

const DOCUMENT_ONLY_EVENT_HANDLERS: readonly string[] = [
	'onreadystatechange',
	'onpointerlockchange',
	'onpointerlockerror',
	'onvisibilitychange',
	'onfullscreenchange',
	'onfullscreenerror',
];

const CLIPBOARD_EVENT_HANDLERS: readonly string[] = [
	'oncopy',
	'oncut',
	'onpaste',
];

const ELEMENT_EVENT_HANDLERS: readonly string[] = [
	'onfullscreenchange',
	'onfullscreenerror',
];

const handlerStore = new WeakMap<object, Map<string, Function | null>>();

function buildEventHandlerDescs(
	names: readonly string[],
	protoObj: object | null,
): PropertyDescriptorMap {
	const descs: PropertyDescriptorMap = {};
	for (const prop of names) {
		const eventType = prop.slice(2);
		const get = markNative(function onGet(this: object): Function | null {
			if (protoObj && this === protoObj) {
				throw new TypeError('Illegal invocation');
			}
			const targetObj = this && typeof this === 'object' ? this : protoObj;
			if (!targetObj) return null;
			return handlerStore.get(targetObj)?.get(prop) ?? null;
		});
		const set = markNative(function onSet(this: object, next: unknown): void {
			if (protoObj && this === protoObj) {
				throw new TypeError('Illegal invocation');
			}
			const targetObj = this && typeof this === 'object' ? this : protoObj;
			if (!targetObj) return;
			let map = handlerStore.get(targetObj);
			if (!map) {
				map = new Map<string, Function | null>();
				handlerStore.set(targetObj, map);
			}
			const prev = map.get(prop) ?? null;
			const fn = typeof next === 'function' ? next : null;
			if (prev === fn) return;
			const et = targetObj as {
				addEventListener?: (t: string, l: Function) => void;
				removeEventListener?: (t: string, l: Function) => void;
			};
			if (prev && typeof et.removeEventListener === 'function') {
				try {
					et.removeEventListener(eventType, prev);
				} catch {
					// Ignore listener removal errors.
				}
			}
			map.set(prop, fn);
			if (fn && typeof et.addEventListener === 'function') {
				try {
					et.addEventListener(eventType, fn);
				} catch {
					// Ignore listener registration errors.
				}
			}
		});
		descs[prop] = { get, set, enumerable: true, configurable: true };
	}
	return descs;
}

function installEventHandlerProps(
	obj: object,
	names: readonly string[],
	isPrototype: boolean,
): void {
	applyMissingDescriptors(
		obj,
		buildEventHandlerDescs(names, isPrototype ? obj : null),
	);
}

// ---------------------------------------------------------------------------
// Missing Chromium ∩ Firefox constructor tables grouped by WebIDL base
// ---------------------------------------------------------------------------

const OBJECT_CTORS: readonly string[] = [
	'XPathExpression',
	'XPathEvaluator',
	'XMLSerializer',
	'WritableStreamDefaultWriter',
	'WritableStreamDefaultController',
	'WebGLVertexArrayObject',
	'WebGLUniformLocation',
	'WebGLTransformFeedback',
	'WebGLTexture',
	'WebGLSync',
	'WebGLShaderPrecisionFormat',
	'WebGLShader',
	'WebGLSampler',
	'WebGLRenderbuffer',
	'WebGLQuery',
	'WebGLProgram',
	'WebGLFramebuffer',
	'WebGLBuffer',
	'WebGLActiveInfo',
	'ViewTransitionTypeSet',
	'ViewTransition',
	'VideoPlaybackQuality',
	'VideoFrame',
	'VideoColorSpace',
	'ValidityState',
	'UserActivation',
	'URLPattern',
	'TransformStreamDefaultController',
	'TimeRanges',
	'TextTrackCueList',
	'TextMetrics',
	'TextEncoderStream',
	'TextDecoderStream',
	'Scheduler',
	'SVGUnitTypes',
	'SVGTransformList',
	'SVGTransform',
	'SVGStringList',
	'SVGRect',
	'SVGPreserveAspectRatio',
	'SVGPointList',
	'SVGPoint',
	'SVGNumberList',
	'SVGNumber',
	'SVGMatrix',
	'SVGLengthList',
	'SVGLength',
	'SVGAnimatedTransformList',
	'SVGAnimatedString',
	'SVGAnimatedRect',
	'SVGAnimatedPreserveAspectRatio',
	'SVGAnimatedNumberList',
	'SVGAnimatedNumber',
	'SVGAnimatedLengthList',
	'SVGAnimatedLength',
	'SVGAnimatedInteger',
	'SVGAnimatedEnumeration',
	'SVGAnimatedBoolean',
	'SVGAnimatedAngle',
	'SVGAngle',
	'ResizeObserverSize',
	'ResizeObserverEntry',
	'ReportBody',
	'ReadableStreamDefaultReader',
	'ReadableStreamDefaultController',
	'ReadableStreamBYOBRequest',
	'ReadableStreamBYOBReader',
	'ReadableByteStreamController',
	'RTCStatsReport',
	'RTCRtpTransceiver',
	'RTCRtpSender',
	'RTCRtpReceiver',
	'RTCEncodedVideoFrame',
	'RTCEncodedAudioFrame',
	'RTCCertificate',
	'Plugin',
	'Permissions',
	'PeriodicWave',
	'PerformanceTiming',
	'PerformanceServerTiming',
	'PerformanceObserverEntryList',
	'PerformanceNavigation',
	'OffscreenCanvasRenderingContext2D',
	'NavigationTransition',
	'NavigationPrecommitController',
	'NavigationDestination',
	'NavigationActivation',
	'MutationRecord',
	'MimeType',
	'MediaError',
	'MediaCapabilities',
	'IntersectionObserverEntry',
	'ImageBitmapRenderingContext',
	'ImageBitmap',
	'IdleDeadline',
	'IDBRecord',
	'IDBObjectStore',
	'IDBIndex',
	'IDBFactory',
	'IDBCursor',
	'HighlightRegistry',
	'Highlight',
	'HTMLAllCollection',
	'GeolocationPositionError',
	'GeolocationPosition',
	'GeolocationCoordinates',
	'Geolocation',
	'GamepadHapticActuator',
	'GamepadButton',
	'FileList',
	'EventCounts',
	'EncodedVideoChunk',
	'EncodedAudioChunk',
	'DataTransferItemList',
	'DataTransferItem',
	'DataTransfer',
	'DOMStringMap',
	'DOMStringList',
	'DOMRectReadOnly',
	'DOMRectList',
	'DOMQuad',
	'DOMPointReadOnly',
	'DOMMatrixReadOnly',
	'DOMImplementation',
	'CustomStateSet',
	'Crypto',
	'CountQueuingStrategy',
	'CaretPosition',
	'CanvasPattern',
	'CanvasGradient',
	'CSSRuleList',
	'ByteLengthQueuingStrategy',
	'AudioParamMap',
	'AudioParam',
	'AudioListener',
	'AudioData',
	'AnimationTimeline',
	'AnimationEffect',
	'AbstractRange',
	'FragmentDirective',
	'MediaMetadata',
	'MediaSession',
	'PushManager',
	'PushSubscription',
	'PushSubscriptionOptions',
	'RTCRtpScriptTransform',
	'Sanitizer',
	'SpeechSynthesisVoice',
	'Cache',
	'CacheStorage',
	'CredentialsContainer',
	'Credential',
	'CryptoKey',
	'ImageDecoder',
	'ImageTrack',
	'ImageTrackList',
	'Lock',
	'LockManager',
	'MIDIInputMap',
	'MIDIOutputMap',
	'MediaDeviceInfo',
	'MediaKeyStatusMap',
	'MediaKeySystemAccess',
	'MediaKeys',
	'NavigationPreloadManager',
	'StorageManager',
	'SubtleCrypto',
	'WebTransportBidirectionalStream',
	'WebTransportDatagramDuplexStream',
	'Worklet',
	'AuthenticatorResponse',
	'Clipboard',
	'ClipboardItem',
	'FileSystemHandle',
	'NavigatorLogin',
	'WakeLock',
];

const EVENT_TARGET_CTORS: readonly string[] = [
	'XMLHttpRequestEventTarget',
	'TextTrackList',
	'TextTrackCue',
	'TextTrack',
	'SourceBufferList',
	'RTCSctpTransport',
	'RTCIceTransport',
	'RTCDtlsTransport',
	'RTCDTMFSender',
	'PictureInPictureWindow',
	'PermissionStatus',
	'NavigationHistoryEntry',
	'Navigation',
	'MediaRecorder',
	'MediaQueryList',
	'IDBTransaction',
	'IDBRequest',
	'IDBDatabase',
	'FontFaceSet',
	'CloseWatcher',
	'BaseAudioContext',
	'AudioNode',
	'AudioDecoder',
	'AudioEncoder',
	'VideoDecoder',
	'VideoEncoder',
	'CookieStore',
	'CookieStoreManager',
	'MIDIAccess',
	'MIDIPort',
	'MediaDevices',
	'MediaKeySession',
	'ServiceWorker',
	'ServiceWorkerContainer',
	'ServiceWorkerRegistration',
	'DocumentPictureInPicture',
	'WakeLockSentinel',
];

const EVENT_CTORS: readonly string[] = [
	'WebGLContextEvent',
	'TrackEvent',
	'ToggleEvent',
	'TaskPriorityChangeEvent',
	'RTCTrackEvent',
	'RTCPeerConnectionIceEvent',
	'RTCPeerConnectionIceErrorEvent',
	'RTCErrorEvent',
	'RTCDataChannelEvent',
	'RTCDTMFToneChangeEvent',
	'PictureInPictureEvent',
	'OfflineAudioCompletionEvent',
	'NavigationCurrentEntryChangeEvent',
	'NavigateEvent',
	'MediaStreamTrackEvent',
	'MediaStreamEvent',
	'MediaQueryListEvent',
	'MediaEncryptedEvent',
	'IDBVersionChangeEvent',
	'GamepadEvent',
	'FormDataEvent',
	'FontFaceSetLoadEvent',
	'ContentVisibilityAutoStateChangeEvent',
	'CommandEvent',
	'BlobEvent',
	'AudioProcessingEvent',
	'AnimationPlaybackEvent',
	'DocumentPictureInPictureEvent',
	'SpeechSynthesisEvent',
	'CookieChangeEvent',
	'DeviceMotionEvent',
	'DeviceOrientationEvent',
	'MIDIConnectionEvent',
	'MIDIMessageEvent',
	'MediaKeyMessageEvent',
];

const SUBCLASS_CTORS: ReadonlyArray<
	readonly [base: string, names: readonly string[]]
> = [
	['XMLHttpRequestEventTarget', ['XMLHttpRequestUpload']],
	['Document', ['XMLDocument']],
	['UIEvent', ['TextEvent']],
	['AbortSignal', ['TaskSignal']],
	['AbortController', ['TaskController']],
	['AbstractRange', ['StaticRange']],
	['TextTrackCue', ['VTTCue']],
	['NodeList', ['RadioNodeList']],
	['DOMException', ['RTCError', 'WebTransportError']],
	[
		'PerformanceEntry',
		[
			'PerformancePaintTiming',
			'PerformanceEventTiming',
			'LargestContentfulPaint',
		],
	],
	['Element', ['MathMLElement', 'SVGElement']],
	['IDBRequest', ['IDBOpenDBRequest']],
	['IDBCursor', ['IDBCursorWithValue']],
	[
		'HTMLElement',
		[
			'HTMLTableColElement',
			'HTMLTableCaptionElement',
			'HTMLMarqueeElement',
			'HTMLFrameSetElement',
			'HTMLFrameElement',
			'HTMLFontElement',
			'HTMLDirectoryElement',
		],
	],
	['HTMLCollection', ['HTMLOptionsCollection', 'HTMLFormControlsCollection']],
	[
		'AudioNode',
		[
			'WaveShaperNode',
			'StereoPannerNode',
			'ScriptProcessorNode',
			'PannerNode',
			'MediaStreamAudioSourceNode',
			'MediaStreamAudioDestinationNode',
			'MediaElementAudioSourceNode',
			'IIRFilterNode',
			'DynamicsCompressorNode',
			'DelayNode',
			'ConvolverNode',
			'ChannelSplitterNode',
			'ChannelMergerNode',
			'AudioWorkletNode',
			'AudioScheduledSourceNode',
			'AudioDestinationNode',
		],
	],
	['AudioScheduledSourceNode', ['ConstantSourceNode', 'AudioBufferSourceNode']],
	['Animation', ['CSSTransition', 'CSSAnimation']],
	[
		'CSSRule',
		[
			'CSSPropertyRule',
			'CSSPositionTryRule',
			'CSSNestedDeclarations',
			'CSSNamespaceRule',
			'CSSLayerStatementRule',
			'CSSImportRule',
			'CSSGroupingRule',
			'CSSFontPaletteValuesRule',
			'CSSFontFaceRule',
			'CSSCounterStyleRule',
			'CSSFontFeatureValuesRule',
		],
	],
	[
		'CSSGroupingRule',
		[
			'CSSStartingStyleRule',
			'CSSScopeRule',
			'CSSPageRule',
			'CSSLayerBlockRule',
			'CSSConditionRule',
		],
	],
	['CSSConditionRule', ['CSSSupportsRule', 'CSSContainerRule']],
	['CSSStyleDeclaration', ['CSSPositionTryDescriptors']],
	['ReportBody', ['CSPViolationReportBody', 'IntegrityViolationReportBody']],
	['Text', ['CDATASection']],
	['SpeechSynthesisEvent', ['SpeechSynthesisErrorEvent']],
	['Worklet', ['AudioWorklet']],
	['ReadableStream', ['WebTransportReceiveStream']],
	[
		'WritableStream',
		['WebTransportSendStream', 'FileSystemWritableFileStream'],
	],
	['MIDIPort', ['MIDIInput', 'MIDIOutput']],
	['Credential', ['PublicKeyCredential']],
	[
		'AuthenticatorResponse',
		['AuthenticatorAssertionResponse', 'AuthenticatorAttestationResponse'],
	],
	['FileSystemHandle', ['FileSystemDirectoryHandle', 'FileSystemFileHandle']],
	[
		'SVGElement',
		[
			'SVGViewElement',
			'SVGTitleElement',
			'SVGStyleElement',
			'SVGStopElement',
			'SVGScriptElement',
			'SVGPatternElement',
			'SVGMetadataElement',
			'SVGMaskElement',
			'SVGMarkerElement',
			'SVGMPathElement',
			'SVGGraphicsElement',
			'SVGGradientElement',
			'SVGFilterElement',
			'SVGFETurbulenceElement',
			'SVGFETileElement',
			'SVGFESpotLightElement',
			'SVGFESpecularLightingElement',
			'SVGFEPointLightElement',
			'SVGFEOffsetElement',
			'SVGFEMorphologyElement',
			'SVGFEMergeNodeElement',
			'SVGFEMergeElement',
			'SVGFEImageElement',
			'SVGFEGaussianBlurElement',
			'SVGFEFloodElement',
			'SVGFEDropShadowElement',
			'SVGFEDistantLightElement',
			'SVGFEDisplacementMapElement',
			'SVGFEDiffuseLightingElement',
			'SVGFEConvolveMatrixElement',
			'SVGFECompositeElement',
			'SVGFEComponentTransferElement',
			'SVGFEColorMatrixElement',
			'SVGFEBlendElement',
			'SVGDescElement',
			'SVGComponentTransferFunctionElement',
			'SVGClipPathElement',
			'SVGAnimationElement',
		],
	],
	[
		'SVGGraphicsElement',
		[
			'SVGTextContentElement',
			'SVGSymbolElement',
			'SVGSwitchElement',
			'SVGImageElement',
			'SVGGeometryElement',
			'SVGForeignObjectElement',
			'SVGAElement',
		],
	],
	[
		'SVGTextContentElement',
		['SVGTextPositioningElement', 'SVGTextPathElement'],
	],
	['SVGTextPositioningElement', ['SVGTextElement', 'SVGTSpanElement']],
	[
		'SVGAnimationElement',
		[
			'SVGSetElement',
			'SVGAnimateTransformElement',
			'SVGAnimateMotionElement',
			'SVGAnimateElement',
		],
	],
	[
		'SVGGeometryElement',
		[
			'SVGRectElement',
			'SVGPolylineElement',
			'SVGPolygonElement',
			'SVGLineElement',
			'SVGEllipseElement',
			'SVGCircleElement',
		],
	],
	[
		'SVGGradientElement',
		['SVGRadialGradientElement', 'SVGLinearGradientElement'],
	],
	[
		'SVGComponentTransferFunctionElement',
		[
			'SVGFEFuncRElement',
			'SVGFEFuncGElement',
			'SVGFEFuncBElement',
			'SVGFEFuncAElement',
		],
	],
];

// ---------------------------------------------------------------------------
// Core WebIDL constructor factory
// ---------------------------------------------------------------------------

function makeWebIdlCtor(
	name: string,
	BaseCtor: AnyCtor | null,
	kind: 'generic' | 'event' = 'generic',
): AnyCtor {
	if (kind === 'event') {
		const Parent = (BaseCtor ?? Object) as new (
			type: string,
			init?: Record<string, unknown>,
		) => object;
		class ParityEvent extends Parent {
			constructor(type: string, init?: Record<string, unknown>) {
				super(type, init);
				if (init && typeof init === 'object') {
					for (const k in init) {
						if (!Object.prototype.hasOwnProperty.call(init, k)) continue;
						if (!(k in this)) {
							(this as Record<string, unknown>)[k] = init[k];
						}
					}
				}
			}
		}
		markNativePrototype(ParityEvent, name);
		return ParityEvent as unknown as AnyCtor;
	}

	const Parent = (BaseCtor ?? Object) as new (...args: unknown[]) => object;
	class ParityInterface extends Parent {}
	if (name === 'SVGUnitTypes') {
		defineConstants(ParityInterface, [
			['SVG_UNIT_TYPE_UNKNOWN', 0],
			['SVG_UNIT_TYPE_USERSPACEONUSE', 1],
			['SVG_UNIT_TYPE_OBJECTBOUNDINGBOX', 2],
		]);
		defineConstants(ParityInterface.prototype, [
			['SVG_UNIT_TYPE_UNKNOWN', 0],
			['SVG_UNIT_TYPE_USERSPACEONUSE', 1],
			['SVG_UNIT_TYPE_OBJECTBOUNDINGBOX', 2],
		]);
	}
	markNativePrototype(ParityInterface, name);
	return ParityInterface as unknown as AnyCtor;
}

// ---------------------------------------------------------------------------
// Core prototype installers (Node, Element, HTMLElement, Document, etc.)
// ---------------------------------------------------------------------------

function installNodeProtoParity(
	nodeProto: object,
	nodeCtor: unknown,
	currentUrl: () => string,
): void {
	if (PATCHED_PROTOS.has(nodeProto)) return;
	PATCHED_PROTOS.add(nodeProto);
	const nodeConsts: ReadonlyArray<readonly [string, number]> = [
		['ELEMENT_NODE', 1],
		['ATTRIBUTE_NODE', 2],
		['TEXT_NODE', 3],
		['CDATA_SECTION_NODE', 4],
		['ENTITY_REFERENCE_NODE', 5],
		['ENTITY_NODE', 6],
		['PROCESSING_INSTRUCTION_NODE', 7],
		['COMMENT_NODE', 8],
		['DOCUMENT_NODE', 9],
		['DOCUMENT_TYPE_NODE', 10],
		['DOCUMENT_FRAGMENT_NODE', 11],
		['NOTATION_NODE', 12],
		['DOCUMENT_POSITION_DISCONNECTED', 1],
		['DOCUMENT_POSITION_PRECEDING', 2],
		['DOCUMENT_POSITION_FOLLOWING', 4],
		['DOCUMENT_POSITION_CONTAINS', 8],
		['DOCUMENT_POSITION_CONTAINED_BY', 16],
		['DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC', 32],
	];
	if (typeof nodeCtor === 'function') {
		defineConstants(nodeCtor, nodeConsts);
	}
	defineConstants(nodeProto, nodeConsts);

	defineSafePropAccessor(nodeProto, 'nodeType', 0);
	defineSafePropAccessor(nodeProto, 'nodeName', '');
	defineSafePropAccessor(nodeProto, 'baseURI', () => currentUrl());
	defineSafePropAccessor(nodeProto, 'ownerDocument', null);
	defineSafePropAccessor(nodeProto, 'parentNode', null);
	defineSafePropAccessor(nodeProto, 'childNodes', () => []);
	defineSafePropAccessor(nodeProto, 'nodeValue', null);
	defineSafePropAccessor(nodeProto, 'textContent', '');

	defineNativeMethod(nodeProto, 'cloneNode', function cloneNode(this: unknown) {
		return this;
	});
	defineNativeMethod(
		nodeProto,
		'compareDocumentPosition',
		function compareDocumentPosition(
			this: {
				contains?: (n: unknown) => boolean;
			},
			other: unknown,
		): number {
			if (this === other) return 0;
			if (!other || typeof other !== 'object') return 1;
			if (typeof this.contains === 'function' && this.contains(other)) {
				return 16 | 4;
			}
			const otherNode = other as { contains?: (n: unknown) => boolean };
			if (
				typeof otherNode.contains === 'function' &&
				otherNode.contains(this)
			) {
				return 8 | 2;
			}
			return 1 | 32;
		},
	);
	defineNativeMethod(
		nodeProto,
		'getRootNode',
		function getRootNode(this: { parentNode?: unknown }): unknown {
			let cur = this.parentNode as { parentNode?: unknown } | null | undefined;
			if (!cur) return this;
			while (cur.parentNode) {
				cur = cur.parentNode as { parentNode?: unknown };
			}
			return cur;
		},
	);
	defineNativeMethod(nodeProto, 'isDefaultNamespace', () => false);
	defineNativeMethod(
		nodeProto,
		'isEqualNode',
		function isEqualNode(
			this: { nodeType?: number; nodeName?: string },
			other: unknown,
		): boolean {
			if (this === other) return true;
			if (!other || typeof other !== 'object') return false;
			const o = other as { nodeType?: number; nodeName?: string };
			return this.nodeType === o.nodeType && this.nodeName === o.nodeName;
		},
	);
	defineNativeMethod(
		nodeProto,
		'isSameNode',
		function isSameNode(this: unknown, other: unknown): boolean {
			return this === other;
		},
	);
	defineNativeMethod(nodeProto, 'lookupNamespaceURI', () => null);
	defineNativeMethod(nodeProto, 'lookupPrefix', () => null);
	defineNativeMethod(nodeProto, 'normalize', () => {});
	defineNativeMethod(
		nodeProto,
		'replaceChildren',
		function replaceChildren(
			this: {
				childNodes?: unknown[];
				removeChild?: (n: unknown) => unknown;
				appendChild?: (n: unknown) => unknown;
				ownerDocument?: { createTextNode?: (s: string) => unknown };
			},
			...nodes: unknown[]
		) {
			if (
				Array.isArray(this.childNodes) &&
				typeof this.removeChild === 'function'
			) {
				for (const child of this.childNodes.slice()) {
					this.removeChild(child);
				}
			}
			if (typeof this.appendChild === 'function') {
				for (const n of nodes) {
					if (typeof n === 'string' && this.ownerDocument?.createTextNode) {
						this.appendChild(this.ownerDocument.createTextNode(n));
					} else {
						this.appendChild(n);
					}
				}
			}
		},
	);
}

const ELEMENT_ARIA_PROPS: readonly string[] = [
	'role',
	'ariaAtomic',
	'ariaAutoComplete',
	'ariaBusy',
	'ariaBrailleLabel',
	'ariaBrailleRoleDescription',
	'ariaChecked',
	'ariaColCount',
	'ariaColIndex',
	'ariaColSpan',
	'ariaCurrent',
	'ariaDescription',
	'ariaDisabled',
	'ariaExpanded',
	'ariaHasPopup',
	'ariaHidden',
	'ariaInvalid',
	'ariaKeyShortcuts',
	'ariaLabel',
	'ariaLevel',
	'ariaLive',
	'ariaModal',
	'ariaMultiLine',
	'ariaMultiSelectable',
	'ariaOrientation',
	'ariaPlaceholder',
	'ariaPosInSet',
	'ariaPressed',
	'ariaReadOnly',
	'ariaRelevant',
	'ariaRequired',
	'ariaRoleDescription',
	'ariaRowCount',
	'ariaRowIndex',
	'ariaRowSpan',
	'ariaSelected',
	'ariaSetSize',
	'ariaSort',
	'ariaValueMax',
	'ariaValueMin',
	'ariaValueNow',
	'ariaValueText',
	'ariaColIndexText',
	'ariaRowIndexText',
];

const ELEMENT_ARIA_ELEMENT_PROPS: readonly string[] = [
	'ariaActiveDescendantElement',
	'ariaControlsElements',
	'ariaDescribedByElements',
	'ariaDetailsElements',
	'ariaErrorMessageElements',
	'ariaFlowToElements',
	'ariaLabelledByElements',
];

function installElementProtoParity(
	elProto: object,
	nodeProto: object,
	target: Record<string, unknown>,
): void {
	if (PATCHED_PROTOS.has(elProto)) return;
	PATCHED_PROTOS.add(elProto);
	defineSafePropAccessor(
		elProto,
		'namespaceURI',
		'http://www.w3.org/1999/xhtml',
	);
	defineSafePropAccessor(elProto, 'prefix', null);
	defineSafePropAccessor(elProto, 'localName', '');
	defineSafePropAccessor(elProto, 'tagName', '');
	defineAttrAccessor(elProto, 'slot', 'slot');
	defineSafePropAccessor(elProto, 'part', () => []);
	defineSafePropAccessor(elProto, 'assignedSlot', null);
	defineSafePropAccessor(elProto, 'clientTop', 0);
	defineSafePropAccessor(elProto, 'clientLeft', 0);
	defineSafePropAccessor(elProto, 'currentCSSZoom', 1);

	installEventHandlerProps(elProto, ELEMENT_EVENT_HANDLERS, true);
	for (const ariaProp of ELEMENT_ARIA_PROPS) {
		const attr =
			ariaProp === 'role' ? 'role' : `aria-${ariaProp.slice(4).toLowerCase()}`;
		if (Object.getOwnPropertyDescriptor(elProto, ariaProp)) continue;
		const get = markNative(
			function ariaGet(this: {
				getAttribute?: (k: string) => string | null;
			}): unknown {
				if (!this || typeof this !== 'object' || isPrototypeReceiver(this)) {
					return undefined;
				}
				return typeof this.getAttribute === 'function'
					? (this.getAttribute(attr) ?? null)
					: null;
			},
			`get ${ariaProp}`,
			0,
		);
		const set = markNative(
			function ariaSet(
				this: {
					setAttribute?: (k: string, v: string) => void;
					removeAttribute?: (k: string) => void;
				},
				value: unknown,
			): void {
				if (!this || typeof this !== 'object' || isPrototypeReceiver(this)) {
					throw new TypeError('Illegal invocation');
				}
				if (value === null || value === undefined) {
					this.removeAttribute?.(attr);
				} else {
					this.setAttribute?.(attr, String(value));
				}
			},
			`set ${ariaProp}`,
			1,
		);
		defineIfMissing(elProto, ariaProp, {
			get,
			set,
			enumerable: true,
			configurable: true,
		});
	}
	for (const ariaElProp of ELEMENT_ARIA_ELEMENT_PROPS) {
		defineSafePropAccessor(elProto, ariaElProp, null);
	}

	mirrorDescriptors(nodeProto, elProto, [
		'after',
		'append',
		'before',
		'prepend',
		'remove',
		'replaceChildren',
		'replaceWith',
	]);

	defineNativeMethod(elProto, 'checkVisibility', () => true);
	defineNativeMethod(
		elProto,
		'getAttributeNS',
		function getAttributeNS(
			this: { getAttribute?: (n: string) => string | null },
			_ns: string | null,
			name: string,
		) {
			return typeof this.getAttribute === 'function'
				? this.getAttribute(name)
				: null;
		},
	);
	defineNativeMethod(
		elProto,
		'setAttributeNS',
		function setAttributeNS(
			this: { setAttribute?: (n: string, v: string) => void },
			_ns: string | null,
			name: string,
			value: string,
		) {
			this.setAttribute?.(name, String(value));
		},
	);
	defineNativeMethod(
		elProto,
		'removeAttributeNS',
		function removeAttributeNS(
			this: { removeAttribute?: (n: string) => void },
			_ns: string | null,
			name: string,
		) {
			this.removeAttribute?.(name);
		},
	);
	defineNativeMethod(
		elProto,
		'hasAttributeNS',
		function hasAttributeNS(
			this: { hasAttribute?: (n: string) => boolean },
			_ns: string | null,
			name: string,
		) {
			return typeof this.hasAttribute === 'function'
				? this.hasAttribute(name)
				: false;
		},
	);
	defineNativeMethod(
		elProto,
		'hasAttributes',
		function hasAttributes(this: {
			attributes?: { length?: number; size?: number };
		}) {
			if (!this.attributes) return false;
			if (typeof this.attributes.size === 'number')
				return this.attributes.size > 0;
			if (typeof this.attributes.length === 'number') {
				return this.attributes.length > 0;
			}
			return false;
		},
	);
	defineNativeMethod(
		elProto,
		'getAttributeNode',
		function getAttributeNode(
			this: {
				attributes?: {
					getNamedItem?: (name: string) => unknown;
				};
			},
			name: string,
		) {
			if (
				!this.attributes ||
				typeof this.attributes.getNamedItem !== 'function'
			) {
				return null;
			}
			return this.attributes.getNamedItem(String(name)) ?? null;
		},
	);
	defineNativeMethod(
		elProto,
		'getAttributeNodeNS',
		function getAttributeNodeNS(
			this: {
				attributes?: {
					getNamedItemNS?: (ns: string | null, localName: string) => unknown;
				};
			},
			namespace: string | null,
			localName: string,
		) {
			if (
				!this.attributes ||
				typeof this.attributes.getNamedItemNS !== 'function'
			) {
				return null;
			}
			return (
				this.attributes.getNamedItemNS(namespace ?? null, String(localName)) ??
				null
			);
		},
	);
	defineNativeMethod(elProto, 'setAttributeNode', () => null);
	defineNativeMethod(elProto, 'setAttributeNodeNS', () => null);
	defineNativeMethod(
		elProto,
		'removeAttributeNode',
		function removeAttributeNode(
			this: {
				attributes?: {
					removeNamedItem?: (name: string) => unknown;
				};
				removeAttribute?: (name: string) => void;
			},
			attr: { name?: unknown; ownerElement?: unknown } | null,
		) {
			if (!attr || typeof attr !== 'object' || typeof attr.name !== 'string') {
				throw new TypeError(
					"Failed to execute 'removeAttributeNode' on 'Element': parameter 1 is not of type 'Attr'.",
				);
			}
			if (
				this.attributes &&
				typeof this.attributes.removeNamedItem === 'function'
			) {
				return this.attributes.removeNamedItem(attr.name);
			}
			if (typeof this.removeAttribute === 'function') {
				this.removeAttribute(attr.name);
			}
			return attr;
		},
	);
	defineNativeMethod(
		elProto,
		'getClientRects',
		function getClientRects(this: {
			isConnected?: boolean;
			ownerDocument?: {
				defaultView?: {
					getComputedStyle?: (el: unknown) => { display?: string } | null;
				} | null;
			} | null;
			getBoundingClientRect?: () => unknown;
		}) {
			const makeList = (items: unknown[]) => {
				Object.defineProperty(items, 'item', {
					value(index: number) {
						const i = Math.trunc(Number(index));
						if (!Number.isFinite(i) || i < 0 || i >= items.length) {
							return null;
						}
						return items[i] ?? null;
					},
					writable: true,
					enumerable: false,
					configurable: true,
				});
				return items;
			};
			if (this.isConnected === false) {
				return makeList([]);
			}
			const view = this.ownerDocument?.defaultView;
			const gcs =
				typeof view?.getComputedStyle === 'function'
					? view.getComputedStyle.bind(view)
					: typeof (
								globalThis as {
									getComputedStyle?: (
										el: unknown,
									) => { display?: string } | null;
								}
						  ).getComputedStyle === 'function'
						? (
								globalThis as {
									getComputedStyle: (
										el: unknown,
									) => { display?: string } | null;
								}
							).getComputedStyle
						: null;
			if (gcs) {
				try {
					const cs = gcs(this);
					if (cs && cs.display === 'none') {
						return makeList([]);
					}
				} catch {
					// Ignore if element is not accepted by getComputedStyle.
				}
			}
			const rect =
				typeof this.getBoundingClientRect === 'function'
					? this.getBoundingClientRect()
					: null;
			return makeList(rect ? [rect] : []);
		},
	);
	defineNativeMethod(
		elProto,
		'getElementsByTagNameNS',
		function getElementsByTagNameNS(
			this: { getElementsByTagName?: (n: string) => unknown },
			_ns: string | null,
			name: string,
		) {
			return typeof this.getElementsByTagName === 'function'
				? this.getElementsByTagName(name)
				: [];
		},
	);
	defineNativeMethod(
		elProto,
		'getHTML',
		function getHTML(this: { innerHTML?: string }) {
			return this.innerHTML ?? '';
		},
	);
	if (
		typeof (elProto as { setHTMLUnsafe?: unknown }).setHTMLUnsafe !== 'function'
	) {
		defineNativeMethod(
			elProto,
			'setHTMLUnsafe',
			function setHTMLUnsafe(this: { innerHTML?: string }, html: string) {
				this.innerHTML = String(html);
			},
		);
	}
	defineNativeMethod(
		elProto,
		'setHTML',
		function setHTML(this: { innerHTML?: string }, html: string) {
			this.innerHTML = String(html);
		},
	);
	defineNativeMethod(elProto, 'hasPointerCapture', () => false);
	defineNativeMethod(elProto, 'setPointerCapture', () => {});
	defineNativeMethod(elProto, 'releasePointerCapture', () => {});
	defineNativeMethod(
		elProto,
		'moveBefore',
		function moveBefore(
			this: { insertBefore?: (n: unknown, r: unknown) => unknown },
			node: unknown,
			child: unknown,
		) {
			this.insertBefore?.(node, child);
		},
	);
	defineNativeMethod(elProto, 'requestFullscreen', () =>
		Promise.reject(new Error('Fullscreen not allowed')),
	);
	defineNativeMethod(elProto, 'requestPointerLock', () => {});
	defineNativeMethod(
		elProto,
		'scroll',
		function scroll(
			this: { scrollLeft?: number; scrollTop?: number },
			xOrOpts?: number | { left?: number; top?: number },
			y?: number,
		) {
			if (typeof xOrOpts === 'object' && xOrOpts !== null) {
				if (typeof xOrOpts.left === 'number') this.scrollLeft = xOrOpts.left;
				if (typeof xOrOpts.top === 'number') this.scrollTop = xOrOpts.top;
			} else {
				if (typeof xOrOpts === 'number') this.scrollLeft = xOrOpts;
				if (typeof y === 'number') this.scrollTop = y;
			}
		},
	);
	defineNativeMethod(
		elProto,
		'scrollTo',
		(elProto as Record<string, (...a: unknown[]) => unknown>).scroll,
	);
	defineNativeMethod(
		elProto,
		'scrollBy',
		function scrollBy(
			this: { scrollLeft?: number; scrollTop?: number },
			xOrOpts?: number | { left?: number; top?: number },
			y?: number,
		) {
			if (typeof xOrOpts === 'object' && xOrOpts !== null) {
				const dx = Number(xOrOpts.left ?? 0);
				const dy = Number(xOrOpts.top ?? 0);
				if (Number.isFinite(dx)) {
					this.scrollLeft = (this.scrollLeft ?? 0) + dx;
				}
				if (Number.isFinite(dy)) {
					this.scrollTop = (this.scrollTop ?? 0) + dy;
				}
			} else {
				const dx = Number(xOrOpts ?? 0);
				const dy = Number(y ?? 0);
				if (Number.isFinite(dx)) {
					this.scrollLeft = (this.scrollLeft ?? 0) + dx;
				}
				if (Number.isFinite(dy)) {
					this.scrollTop = (this.scrollTop ?? 0) + dy;
				}
			}
		},
	);
	defineNativeMethod(
		elProto,
		'scrollIntoView',
		function scrollIntoView(
			this: {
				nodeId?: number;
				ownerDocument?: {
					isDisposed?: boolean;
					_onScrollIntoView?: (nodeId: number, arg?: unknown) => void;
				} | null;
			},
			arg?: boolean | Record<string, unknown>,
		) {
			const doc = this?.ownerDocument;
			if (
				doc &&
				!doc.isDisposed &&
				typeof this.nodeId === 'number' &&
				this.nodeId > 0
			) {
				doc._onScrollIntoView?.(this.nodeId, arg);
			}
		},
	);
	defineNativeMethod(
		elProto,
		'webkitMatchesSelector',
		function webkitMatchesSelector(
			this: { matches?: (s: string) => boolean },
			sel: string,
		) {
			return typeof this.matches === 'function' ? this.matches(sel) : false;
		},
	);
	defineNativeMethod(elProto, 'ariaNotify', () => {});
	void target;
}

function installHtmlElementProtoParity(
	htmlProto: object,
	elProto: object,
): void {
	if (PATCHED_PROTOS.has(htmlProto)) return;
	PATCHED_PROTOS.add(htmlProto);
	mirrorDescriptors(elProto, htmlProto, [
		'title',
		'hidden',
		'tabIndex',
		'style',
		'dataset',
		'innerText',
		'offsetParent',
		'offsetTop',
		'offsetLeft',
		'offsetWidth',
		'offsetHeight',
		'blur',
		'focus',
	]);

	if (!cachedHtmlDescs) {
		const descs: PropertyDescriptorMap = {
			lang: createAttrAccessorDesc('lang'),
			translate: createSafePropAccessorDesc('translate', true),
			dir: createAttrAccessorDesc('dir'),
			inert: createAttrAccessorDesc('inert', 'boolean'),
			accessKey: createAttrAccessorDesc('accesskey'),
			draggable: createAttrAccessorDesc('draggable', 'boolean'),
			spellcheck: createSafePropAccessorDesc('spellcheck', true),
			autocapitalize: createAttrAccessorDesc('autocapitalize'),
			contentEditable: createAttrAccessorDesc('contenteditable'),
			enterKeyHint: createAttrAccessorDesc('enterkeyhint'),
			isContentEditable: createSafePropAccessorDesc('isContentEditable', false),
			inputMode: createAttrAccessorDesc('inputmode'),
			popover: createAttrAccessorDesc('popover'),
			outerText: createSafePropAccessorDesc('outerText', (self: object) =>
				String((self as { innerText?: string }).innerText ?? ''),
			),
			nonce: createAttrAccessorDesc('nonce'),
			autofocus: createAttrAccessorDesc('autofocus', 'boolean'),
			autocorrect: createSafePropAccessorDesc('autocorrect', false),
			click: {
				value: markNative(
					function click(this: { dispatchEvent?: (e: unknown) => boolean }) {
						if (typeof this.dispatchEvent === 'function') {
							const Ev = (
								globalThis as { Event?: new (t: string, i?: object) => unknown }
							).Event;
							if (Ev) {
								this.dispatchEvent(
									new Ev('click', { bubbles: true, cancelable: true }),
								);
							}
						}
					},
					'click',
					0,
				),
				writable: true,
				enumerable: true,
				configurable: true,
			},
			hidePopover: {
				value: markNative(() => {}, 'hidePopover', 0),
				writable: true,
				enumerable: true,
				configurable: true,
			},
			showPopover: {
				value: markNative(() => {}, 'showPopover', 0),
				writable: true,
				enumerable: true,
				configurable: true,
			},
			togglePopover: {
				value: markNative(() => false, 'togglePopover', 0),
				writable: true,
				enumerable: true,
				configurable: true,
			},
			...buildEventHandlerDescs(
				[...GLOBAL_EVENT_HANDLERS, ...CLIPBOARD_EVENT_HANDLERS],
				null,
			),
		};
		cachedHtmlDescs = descs;
	}
	applyMissingDescriptors(htmlProto, cachedHtmlDescs);
	if (!('offsetParent' in htmlProto)) {
		defineIfMissing(
			htmlProto,
			'offsetParent',
			createSafePropAccessorDesc('offsetParent', null),
		);
	}
}

function installDocumentProtoParity(
	docProto: object,
	elProto: object,
	nodeProto: object,
	ctx: BrowserParityContext,
): void {
	if (PATCHED_PROTOS.has(docProto)) return;
	PATCHED_PROTOS.add(docProto);
	// VirtualDocument.prototype is shared across pooled documents; resolve each
	// receiver's own documentProxy via _exposedDocument instead of closing over
	// the first WorkerDomBridge's ctx.documentProxy.
	const resolveDocProxy = (
		self: unknown,
	): Record<string, unknown> | undefined => {
		const exposed =
			self && typeof self === 'object'
				? (self as { _exposedDocument?: unknown })._exposedDocument
				: undefined;
		return exposed && typeof exposed === 'object'
			? (exposed as Record<string, unknown>)
			: ctx.documentProxy;
	};
	const activeProxyKeys = new WeakMap<object, Set<string>>();
	const proxyVal = <T>(key: string, fallback: T): ((self: object) => T) => {
		return (self: object) => {
			const docProxy = resolveDocProxy(self);
			if (!docProxy) return fallback;
			let active = activeProxyKeys.get(docProxy);
			if (active?.has(key)) return fallback;
			if (!active) {
				active = new Set<string>();
				activeProxyKeys.set(docProxy, active);
			}
			active.add(key);
			try {
				if (key in docProxy) {
					return docProxy[key] as T;
				}
				return fallback;
			} finally {
				active.delete(key);
			}
		};
	};

	const simpleDocProps: ReadonlyArray<
		readonly [string, unknown | ((self: object) => unknown)]
	> = [
		['implementation', proxyVal('implementation', null)],
		['URL', proxyVal('URL', ctx.currentUrl())],
		['documentURI', proxyVal('documentURI', ctx.currentUrl())],
		['compatMode', 'CSS1Compat'],
		['characterSet', 'UTF-8'],
		['charset', 'UTF-8'],
		['inputEncoding', 'UTF-8'],
		['contentType', 'text/html'],
		['doctype', null],
		['domain', proxyVal('domain', '')],
		['referrer', proxyVal('referrer', '')],
		['cookie', proxyVal('cookie', '')],
		['lastModified', ''],
		['readyState', 'complete'],
		['dir', ''],
		['images', proxyVal('images', [])],
		['embeds', () => []],
		['plugins', () => []],
		['links', proxyVal('links', [])],
		['forms', proxyVal('forms', [])],
		['scripts', proxyVal('scripts', [])],
		['currentScript', proxyVal('currentScript', null)],
		['defaultView', proxyVal('defaultView', ctx.target)],
		['designMode', 'off'],
		['anchors', () => []],
		['applets', () => []],
		['fgColor', ''],
		['linkColor', ''],
		['vlinkColor', ''],
		['alinkColor', ''],
		['bgColor', ''],
		// Real browsers expose HTMLAllCollection with [[IsHTMLDDA]] so
		// `Boolean(document.all)` is false and `typeof document.all === 'undefined'`.
		// Returning `undefined` breaks `x === document.all` checks used in Google
		// Polymer Resin (`D || D === document.all`), while `NaN` keeps `!!document.all`
		// falsy and `undefined === document.all` / `null === document.all` false.
		['all', Number.NaN],
		[
			'scrollingElement',
			(self: object) =>
				(self as { documentElement?: unknown }).documentElement ?? null,
		],
		['hidden', false],
		['visibilityState', 'visible'],
		['fullscreenEnabled', false],
		['fullscreen', false],
		['rootElement', null],
		['activeViewTransition', null],
		['pictureInPictureEnabled', false],
		[
			'children',
			(self: object) =>
				(self as { documentElement?: unknown }).documentElement
					? [(self as { documentElement: unknown }).documentElement]
					: [],
		],
		[
			'firstElementChild',
			(self: object) =>
				(self as { documentElement?: unknown }).documentElement ?? null,
		],
		[
			'lastElementChild',
			(self: object) =>
				(self as { documentElement?: unknown }).documentElement ?? null,
		],
		[
			'childElementCount',
			(self: object) =>
				(self as { documentElement?: unknown }).documentElement ? 1 : 0,
		],
		['styleSheets', proxyVal('styleSheets', [])],
		['pointerLockElement', null],
		['fullscreenElement', null],
		['adoptedStyleSheets', () => []],
		['pictureInPictureElement', null],
		[
			'fonts',
			(self: object) => {
				let set = documentFontFaceSets.get(self);
				if (!set) {
					set = new VirtualFontFaceSet();
					documentFontFaceSets.set(self, set);
				}
				return set;
			},
		],
		['fragmentDirective', () => ({})],
	];
	for (const [k, fb] of simpleDocProps) {
		defineSafePropAccessor(docProto, k, fb);
	}

	if (!cachedDocHandlerDescs) {
		cachedDocHandlerDescs = buildEventHandlerDescs(
			[
				...GLOBAL_EVENT_HANDLERS,
				...DOCUMENT_ONLY_EVENT_HANDLERS,
				...CLIPBOARD_EVENT_HANDLERS,
			],
			null,
		);
	}
	applyMissingDescriptors(docProto, cachedDocHandlerDescs);

	mirrorDescriptors(nodeProto, docProto, [
		'append',
		'prepend',
		'replaceChildren',
	]);
	mirrorDescriptors(elProto, docProto, ['getElementsByTagNameNS']);

	const docProxyMethods: readonly string[] = [
		'adoptNode',
		'createAttribute',
		'createAttributeNS',
		'createCDATASection',
		'createElementNS',
		'createEvent',
		'createExpression',
		'createNSResolver',
		'createNodeIterator',
		'createProcessingInstruction',
		'createRange',
		'createTreeWalker',
		'getSelection',
		'hasFocus',
		'importNode',
		'write',
		'writeln',
	];
	for (const name of docProxyMethods) {
		defineNativeMethod(
			docProto,
			name,
			function docMethod(this: unknown, ...args: unknown[]) {
				const fn = resolveDocProxy(this)?.[name];
				if (typeof fn === 'function') {
					return (fn as (...a: unknown[]) => unknown).apply(this, args);
				}
				return null;
			},
		);
	}

	defineNativeMethod(docProto, 'open', function open(this: unknown) {
		return this;
	});
	defineNativeMethod(docProto, 'close', () => {});
	defineNativeMethod(docProto, 'createAttribute', (name: string) => {
		const attrName = String(name);
		return {
			nodeType: 2,
			name: attrName,
			nodeName: attrName,
			value: '',
			nodeValue: '',
		};
	});
	defineNativeMethod(
		docProto,
		'createAttributeNS',
		(_ns: string | null, name: string) => {
			const attrName = String(name);
			return {
				nodeType: 2,
				name: attrName,
				nodeName: attrName,
				value: '',
				nodeValue: '',
			};
		},
	);
	defineNativeMethod(
		docProto,
		'createCDATASection',
		function createCDATASection(
			this: { createTextNode?: (data: string) => unknown },
			data: string,
		) {
			return typeof this.createTextNode === 'function'
				? this.createTextNode(String(data))
				: { nodeType: 4, data: String(data) };
		},
	);
	defineNativeMethod(
		docProto,
		'createProcessingInstruction',
		(targetName: string, data: string) => {
			const t = String(targetName);
			return {
				nodeType: 7,
				target: t,
				nodeName: t,
				data: String(data),
			};
		},
	);
	defineNativeMethod(docProto, 'createExpression', () => ({
		evaluate: () => null,
	}));
	defineNativeMethod(docProto, 'createNSResolver', (node: unknown) => node);

	defineNativeMethod(docProto, 'captureEvents', () => {});
	defineNativeMethod(docProto, 'releaseEvents', () => {});
	defineNativeMethod(docProto, 'clear', () => {});
	defineNativeMethod(docProto, 'caretPositionFromPoint', () => null);
	defineNativeMethod(docProto, 'caretRangeFromPoint', () => null);
	defineNativeMethod(docProto, 'elementFromPoint', () => null);
	defineNativeMethod(docProto, 'elementsFromPoint', () => []);
	defineNativeMethod(docProto, 'evaluate', () => null);
	defineNativeMethod(docProto, 'execCommand', () => false);
	defineNativeMethod(docProto, 'queryCommandEnabled', () => false);
	defineNativeMethod(docProto, 'queryCommandIndeterm', () => false);
	defineNativeMethod(docProto, 'queryCommandState', () => false);
	defineNativeMethod(docProto, 'queryCommandSupported', () => false);
	defineNativeMethod(docProto, 'queryCommandValue', () => '');
	defineNativeMethod(docProto, 'exitFullscreen', () => Promise.resolve());
	defineNativeMethod(docProto, 'exitPictureInPicture', () => Promise.resolve());
	defineNativeMethod(docProto, 'exitPointerLock', () => {});
	defineNativeMethod(docProto, 'hasStorageAccess', () => Promise.resolve(true));
	defineNativeMethod(docProto, 'requestStorageAccess', () => Promise.resolve());
	defineNativeMethod(
		docProto,
		'getElementsByName',
		function getElementsByName(
			this: { querySelectorAll?: (s: string) => unknown },
			name: string,
		) {
			if (typeof this.querySelectorAll === 'function') {
				const rawName = String(name);
				let escaped = rawName;
				if (/[\\"\n\r\f]/.test(rawName)) {
					let out = '';
					let last = 0;
					const len = rawName.length;
					for (let i = 0; i < len; i++) {
						const c = rawName.charCodeAt(i);
						let rep: string;
						if (c === 92) rep = '\\\\';
						else if (c === 34) rep = '\\"';
						else if (c === 10) rep = '\\a ';
						else if (c === 13) rep = '\\d ';
						else if (c === 12) rep = '\\c ';
						else continue;
						out += rawName.slice(last, i) + rep;
						last = i + 1;
					}
					escaped = last === 0 ? rawName : out + rawName.slice(last);
				}
				return this.querySelectorAll(`[name="${escaped}"]`);
			}
			return [];
		},
	);
	defineNativeMethod(
		docProto,
		'moveBefore',
		function moveBefore(
			this: { insertBefore?: (n: unknown, r: unknown) => unknown },
			node: unknown,
			child: unknown,
		) {
			this.insertBefore?.(node, child);
		},
	);
	defineNativeMethod(docProto, 'startViewTransition', (cb?: () => unknown) => {
		const done = Promise.resolve().then(() =>
			typeof cb === 'function' ? cb() : undefined,
		);
		return {
			finished: done,
			ready: Promise.resolve(),
			updateCallbackDone: done,
			skipTransition: () => {},
		};
	});
	defineNativeMethod(docProto, 'ariaNotify', () => {});
}

function installSingletonPrototypes(ctx: BrowserParityContext): void {
	const { target } = ctx;
	const EventTargetCtor = target.EventTarget as AnyCtor | undefined;

	// Navigator
	const buildNavigatorCtor = (): AnyCtor => {
		class Navigator {
			constructor() {
				throw new TypeError('Illegal constructor');
			}
		}
		const p = Navigator.prototype;
		const navKeys: readonly string[] = [
			'maxTouchPoints',
			'userActivation',
			'geolocation',
			'doNotTrack',
			'mediaCapabilities',
			'permissions',
			'hardwareConcurrency',
			'cookieEnabled',
			'appCodeName',
			'appName',
			'appVersion',
			'platform',
			'product',
			'productSub',
			'userAgent',
			'vendor',
			'vendorSub',
			'language',
			'languages',
			'onLine',
			'webdriver',
			'plugins',
			'mimeTypes',
			'pdfViewerEnabled',
			'mediaSession',
			'clipboard',
			'credentials',
			'mediaDevices',
			'serviceWorker',
			'wakeLock',
			'locks',
			'storage',
			'login',
			'keyboard',
		];
		for (const k of navKeys) {
			defineSafePropAccessor(p, k, () =>
				ctx.navigatorObj && k in ctx.navigatorObj
					? (ctx.navigatorObj as Record<string, unknown>)[k]
					: null,
			);
		}
		defineNativeMethod(p, 'getGamepads', () => []);
		defineNativeMethod(p, 'javaEnabled', () => false);
		defineNativeMethod(p, 'sendBeacon', () => false);
		defineNativeMethod(p, 'requestMIDIAccess', () =>
			Promise.reject(new Error('MIDI unavailable')),
		);
		const requestMediaKeySystemAccessStub = (
			keySystem: unknown,
			supportedConfigurations: unknown,
		): Promise<unknown> => {
			const ks = typeof keySystem === 'string' ? keySystem.trim() : '';
			const configs = Array.isArray(supportedConfigurations)
				? supportedConfigurations
				: [];
			if (!ks || configs.length === 0) {
				return Promise.reject(
					new TypeError(
						"Failed to execute 'requestMediaKeySystemAccess' on 'Navigator': keySystem and supportedConfigurations must be non-empty.",
					),
				);
			}
			const DomExCtor = (target.DOMException ??
				(typeof DOMException === 'function' ? DOMException : undefined)) as
				(new (message?: string, name?: string) => Error) | undefined;
			const msg = `Unsupported keySystem or supportedConfigurations ('${ks}').`;
			const err = DomExCtor
				? new DomExCtor(msg, 'NotSupportedError')
				: Object.assign(new Error(msg), { name: 'NotSupportedError' });
			return Promise.reject(err);
		};
		defineNativeMethod(
			p,
			'requestMediaKeySystemAccess',
			requestMediaKeySystemAccessStub,
		);
		defineNativeMethod(p, 'registerProtocolHandler', () => {});
		markNativePrototype(Navigator, 'Navigator');
		return Navigator as unknown as AnyCtor;
	};
	if (!Object.getOwnPropertyDescriptor(target, 'Navigator')) {
		const navCtor = buildNavigatorCtor();
		if (ctx.navigatorObj) setProtoSafe(ctx.navigatorObj, navCtor.prototype);
		defineIfMissing(target, 'Navigator', {
			value: navCtor,
			writable: true,
			enumerable: false,
			configurable: true,
		});
	} else {
		wrapOrDefineLazy(target, 'Navigator', (c) => {
			markNativePrototype(c, 'Navigator');
			return c;
		});
	}

	// Wire Navigator.prototype onto navigatorObj immediately without breaking lazy Navigator ctor
	if (ctx.navigatorObj) {
		const navInstance = ctx.navigatorObj as Record<string, unknown>;
		defineIfMissing(navInstance, 'appCodeName', {
			value: 'Mozilla',
			writable: false,
			enumerable: true,
			configurable: true,
		});
		defineIfMissing(navInstance, 'product', {
			value: 'Gecko',
			writable: false,
			enumerable: true,
			configurable: true,
		});
		defineIfMissing(navInstance, 'productSub', {
			value: '20030107',
			writable: false,
			enumerable: true,
			configurable: true,
		});
		defineIfMissing(navInstance, 'vendorSub', {
			value: '',
			writable: false,
			enumerable: true,
			configurable: true,
		});
		defineIfMissing(navInstance, 'doNotTrack', {
			value: null,
			writable: false,
			enumerable: true,
			configurable: true,
		});
		defineIfMissing(navInstance, 'pdfViewerEnabled', {
			value: true,
			writable: false,
			enumerable: true,
			configurable: true,
		});
		defineIfMissing(navInstance, 'getGamepads', {
			value: markNative(() => [], 'getGamepads', 0),
			writable: true,
			enumerable: true,
			configurable: true,
		});
		defineIfMissing(navInstance, 'javaEnabled', {
			value: markNative(() => false, 'javaEnabled', 0),
			writable: true,
			enumerable: true,
			configurable: true,
		});
		defineLazyProperty(
			navInstance,
			'userActivation',
			() => ({
				hasBeenActive: false,
				isActive: false,
				[Symbol.toStringTag]: 'UserActivation',
			}),
			true,
		);
		defineLazyProperty(
			navInstance,
			'mediaCapabilities',
			() => ({
				decodingInfo: markNative(
					() =>
						Promise.resolve({
							supported: true,
							smooth: true,
							powerEfficient: false,
						}),
					'decodingInfo',
					1,
				),
				encodingInfo: markNative(
					() =>
						Promise.resolve({
							supported: true,
							smooth: true,
							powerEfficient: false,
						}),
					'encodingInfo',
					1,
				),
				[Symbol.toStringTag]: 'MediaCapabilities',
			}),
			true,
		);
		defineLazyProperty(
			navInstance,
			'mediaSession',
			() => ({
				metadata: null,
				playbackState: 'none',
				setActionHandler: markNative(() => {}, 'setActionHandler', 2),
				setPositionState: markNative(() => {}, 'setPositionState', 0),
				setMicrophoneActive: markNative(() => {}, 'setMicrophoneActive', 1),
				setCameraActive: markNative(() => {}, 'setCameraActive', 1),
				[Symbol.toStringTag]: 'MediaSession',
			}),
			true,
		);
		defineLazyProperty(
			navInstance,
			'login',
			() => ({
				setStatus: markNative(() => Promise.resolve(), 'setStatus', 1),
				[Symbol.toStringTag]: 'NavigatorLogin',
			}),
			true,
		);
		const usQwertyLayout: readonly (readonly [string, string])[] = [
			['Backquote', '`'],
			['Digit1', '1'],
			['Digit2', '2'],
			['Digit3', '3'],
			['Digit4', '4'],
			['Digit5', '5'],
			['Digit6', '6'],
			['Digit7', '7'],
			['Digit8', '8'],
			['Digit9', '9'],
			['Digit0', '0'],
			['Minus', '-'],
			['Equal', '='],
			['KeyQ', 'q'],
			['KeyW', 'w'],
			['KeyE', 'e'],
			['KeyR', 'r'],
			['KeyT', 't'],
			['KeyY', 'y'],
			['KeyU', 'u'],
			['KeyI', 'i'],
			['KeyO', 'o'],
			['KeyP', 'p'],
			['BracketLeft', '['],
			['BracketRight', ']'],
			['Backslash', '\\'],
			['KeyA', 'a'],
			['KeyS', 's'],
			['KeyD', 'd'],
			['KeyF', 'f'],
			['KeyG', 'g'],
			['KeyH', 'h'],
			['KeyJ', 'j'],
			['KeyK', 'k'],
			['KeyL', 'l'],
			['Semicolon', ';'],
			['Quote', "'"],
			['KeyZ', 'z'],
			['KeyX', 'x'],
			['KeyC', 'c'],
			['KeyV', 'v'],
			['KeyB', 'b'],
			['KeyN', 'n'],
			['KeyM', 'm'],
			['Comma', ','],
			['Period', '.'],
			['Slash', '/'],
		];
		defineLazyProperty(
			navInstance,
			'keyboard',
			() => ({
				getLayoutMap: markNative(
					() => {
						const layout = new Map<string, string>(usQwertyLayout);
						Object.defineProperty(layout, Symbol.toStringTag, {
							value: 'KeyboardLayoutMap',
							writable: false,
							enumerable: false,
							configurable: true,
						});
						return Promise.resolve(layout);
					},
					'getLayoutMap',
					0,
				),
				lock: markNative(() => Promise.resolve(), 'lock', 0),
				unlock: markNative(() => {}, 'unlock', 0),
				[Symbol.toStringTag]: 'Keyboard',
			}),
			true,
		);
		defineNativeMethod(navInstance, 'requestMIDIAccess', () =>
			Promise.reject(new Error('MIDI unavailable')),
		);
		defineNativeMethod(navInstance, 'registerProtocolHandler', () => {});
	}

	// Location
	if (!Object.getOwnPropertyDescriptor(target, 'Location')) {
		class Location {
			constructor() {
				throw new TypeError('Illegal constructor');
			}
		}
		markNativePrototype(Location, 'Location');
		if (ctx.locationObj) setProtoSafe(ctx.locationObj, Location.prototype);
		defineIfMissing(target, 'Location', {
			value: Location,
			writable: true,
			enumerable: false,
			configurable: true,
		});
	} else {
		wrapOrDefineLazy(target, 'Location', (c) => {
			markNativePrototype(c, 'Location');
			return c;
		});
	}

	// History
	if (!Object.getOwnPropertyDescriptor(target, 'History')) {
		class History {
			constructor() {
				throw new TypeError('Illegal constructor');
			}
		}
		const hp = History.prototype;
		defineSafePropAccessor(hp, 'length', 1);
		defineSafePropAccessor(hp, 'scrollRestoration', 'auto');
		defineSafePropAccessor(hp, 'state', null);
		for (const m of ['back', 'forward', 'go', 'pushState', 'replaceState']) {
			defineNativeMethod(
				hp,
				m,
				function histMethod(this: unknown, ...a: unknown[]) {
					const fn = (ctx.historyObj as Record<string, unknown> | undefined)?.[
						m
					];
					if (typeof fn === 'function') {
						return (fn as (...x: unknown[]) => unknown).apply(this, a);
					}
					return undefined;
				},
			);
		}
		markNativePrototype(History, 'History');
		if (ctx.historyObj) setProtoSafe(ctx.historyObj, History.prototype);
		defineIfMissing(target, 'History', {
			value: History,
			writable: true,
			enumerable: false,
			configurable: true,
		});
	} else {
		wrapOrDefineLazy(target, 'History', (c) => {
			markNativePrototype(c, 'History');
			return c;
		});
	}

	// Screen (extends EventTarget)
	if (!Object.getOwnPropertyDescriptor(target, 'Screen')) {
		const Base = (target.EventTarget ?? Object) as new () => object;
		class Screen extends Base {
			constructor() {
				super();
				throw new TypeError('Illegal constructor');
			}
		}
		const sp = Screen.prototype;
		for (const [k, v] of [
			['availWidth', 1280],
			['availHeight', 720],
			['width', 1280],
			['height', 720],
			['colorDepth', 24],
			['pixelDepth', 24],
			['availLeft', 0],
			['availTop', 0],
			['orientation', null],
		] as const) {
			defineSafePropAccessor(sp, k, () =>
				ctx.screenObj && k in ctx.screenObj
					? (ctx.screenObj as Record<string, unknown>)[k]
					: v,
			);
		}
		markNativePrototype(Screen, 'Screen');
		if (ctx.screenObj) {
			setProtoSafe(ctx.screenObj, Screen.prototype);
			defineIfMissing(ctx.screenObj, 'availLeft', {
				value: 0,
				writable: false,
				enumerable: true,
				configurable: true,
			});
			defineIfMissing(ctx.screenObj, 'availTop', {
				value: 0,
				writable: false,
				enumerable: true,
				configurable: true,
			});
		}
		defineIfMissing(target, 'Screen', {
			value: Screen,
			writable: true,
			enumerable: false,
			configurable: true,
		});
	} else {
		wrapOrDefineLazy(target, 'Screen', (c) => {
			if (EventTargetCtor) reparentCtorProto(c, 'Screen', EventTargetCtor);
			return c;
		});
	}

	// Move own string properties from navigator, screen, and history onto their
	// prototypes (backed by a closure-scoped store) so Object.getOwnPropertyNames
	// and hasOwnProperty('webdriver') match real Chrome ([]).
	const hoistSingletonOwnPropsToProto = (
		instance: Record<string, unknown> | undefined,
		proto: Record<string, unknown> | undefined,
	): void => {
		if (!instance || !proto) return;
		const backing: Record<string, unknown> = Object.create(null);
		for (const key of Object.getOwnPropertyNames(instance)) {
			const desc = Object.getOwnPropertyDescriptor(instance, key);
			if (!desc || desc.configurable === false) continue;
			Object.defineProperty(backing, key, desc);
			if (!desc.get && !desc.set && typeof desc.value === 'function') {
				Object.defineProperty(proto, key, {
					value: markNative(
						desc.value as (...args: unknown[]) => unknown,
						key,
						(desc.value as { length?: number }).length ?? 0,
					),
					writable: true,
					enumerable: true,
					configurable: true,
				});
			} else {
				const getter = markNative(
					function singletonGetter(this: unknown) {
						return backing[key];
					},
					`get ${key}`,
					0,
				);
				const setter =
					desc.set || desc.writable
						? markNative(
								function singletonSetter(this: unknown, next: unknown) {
									backing[key] = next;
								},
								`set ${key}`,
								1,
							)
						: undefined;
				Object.defineProperty(proto, key, {
					get: getter,
					set: setter,
					enumerable: true,
					configurable: true,
				});
			}
			try {
				delete instance[key];
			} catch {
				// Ignore non-deletable properties.
			}
		}
	};
	if (ctx.navigatorObj) {
		const navProto = Object.getPrototypeOf(ctx.navigatorObj) as Record<
			string,
			unknown
		> | null;
		if (navProto && navProto !== Object.prototype) {
			hoistSingletonOwnPropsToProto(
				ctx.navigatorObj as Record<string, unknown>,
				navProto,
			);
		}
	}
	if (ctx.screenObj) {
		const screenProto = Object.getPrototypeOf(ctx.screenObj) as Record<
			string,
			unknown
		> | null;
		if (screenProto && screenProto !== Object.prototype) {
			hoistSingletonOwnPropsToProto(
				ctx.screenObj as Record<string, unknown>,
				screenProto,
			);
		}
	}
	if (ctx.historyObj) {
		const histProto = Object.getPrototypeOf(ctx.historyObj) as Record<
			string,
			unknown
		> | null;
		if (histProto && histProto !== Object.prototype) {
			hoistSingletonOwnPropsToProto(
				ctx.historyObj as Record<string, unknown>,
				histProto,
			);
		}
	}

	// Performance (extends EventTarget)
	if (!Object.getOwnPropertyDescriptor(target, 'Performance')) {
		const Base = (target.EventTarget ?? Object) as new () => object;
		class Performance extends Base {
			constructor() {
				super();
				throw new TypeError('Illegal constructor');
			}
		}
		const pp = Performance.prototype;
		defineSafePropAccessor(
			pp,
			'timeOrigin',
			() =>
				(ctx.performanceObj as { timeOrigin?: number } | undefined)
					?.timeOrigin ?? 0,
		);
		defineSafePropAccessor(
			pp,
			'timing',
			() =>
				(ctx.performanceObj as { timing?: unknown } | undefined)?.timing ??
				null,
		);
		defineSafePropAccessor(
			pp,
			'navigation',
			() =>
				(ctx.performanceObj as { navigation?: unknown } | undefined)
					?.navigation ?? null,
		);
		defineSafePropAccessor(pp, 'eventCounts', () => new Map());
		defineSafePropAccessor(pp, 'interactionCount', 0);
		installEventHandlerProps(pp, ['onresourcetimingbufferfull'], true);
		for (const m of [
			'clearMarks',
			'clearMeasures',
			'clearResourceTimings',
			'getEntries',
			'getEntriesByName',
			'getEntriesByType',
			'mark',
			'measure',
			'setResourceTimingBufferSize',
			'toJSON',
			'now',
		]) {
			defineNativeMethod(
				pp,
				m,
				function perfMethod(this: unknown, ...a: unknown[]) {
					const fn = (
						ctx.performanceObj as Record<string, unknown> | undefined
					)?.[m];
					if (typeof fn === 'function') {
						return (fn as (...x: unknown[]) => unknown).apply(this, a);
					}
					if (m.startsWith('getEntries')) return [];
					if (m === 'now') return 0;
					if (m === 'toJSON') return {};
					return undefined;
				},
			);
		}
		markNativePrototype(Performance, 'Performance');
		if (ctx.performanceObj) {
			const perfInst = ctx.performanceObj as Record<string, unknown>;
			setProtoSafe(perfInst, Performance.prototype);
			defineIfMissing(perfInst, 'clearResourceTimings', {
				value: markNative(() => {}, 'clearResourceTimings', 0),
				writable: true,
				enumerable: true,
				configurable: true,
			});
			defineIfMissing(perfInst, 'setResourceTimingBufferSize', {
				value: markNative(() => {}, 'setResourceTimingBufferSize', 1),
				writable: true,
				enumerable: true,
				configurable: true,
			});
			defineIfMissing(perfInst, 'toJSON', {
				value: markNative(
					() => ({
						timeOrigin: perfInst.timeOrigin,
						timing: perfInst.timing,
						navigation: perfInst.navigation,
					}),
					'toJSON',
					0,
				),
				writable: true,
				enumerable: true,
				configurable: true,
			});
			defineIfMissing(perfInst, 'interactionCount', {
				value: 0,
				writable: false,
				enumerable: true,
				configurable: true,
			});
			defineLazyProperty(
				perfInst,
				'eventCounts',
				() => {
					const counts = new Map<string, number>();
					markNativeObject(counts, 'EventCounts');
					return counts;
				},
				true,
			);
		}
		defineIfMissing(target, 'Performance', {
			value: Performance,
			writable: true,
			enumerable: false,
			configurable: true,
		});
	} else {
		wrapOrDefineLazy(target, 'Performance', (c) => {
			if (EventTargetCtor) reparentCtorProto(c, 'Performance', EventTargetCtor);
			return c;
		});
	}
}

// ---------------------------------------------------------------------------
// Element tag prototype parity (Form, Input, Script, Style, IFrame, Canvas)
// ---------------------------------------------------------------------------

function getTagCachedDescs(
	name: string,
	build: () => PropertyDescriptorMap,
): PropertyDescriptorMap {
	let cached = cachedTagDescs.get(name);
	if (!cached) {
		cached = build();
		cachedTagDescs.set(name, cached);
	}
	return cached;
}

function methodDesc(
	name: string,
	fn: (...args: any[]) => unknown,
	length = fn.length,
): PropertyDescriptor {
	markNative(fn, name, length);
	return { value: fn, writable: true, enumerable: true, configurable: true };
}

function installSpecificElementProtos(
	target: Record<string, unknown>,
	elProto: object,
	htmlProto: object,
): void {
	const installTagProto = (name: string, fn: (proto: object) => void): void => {
		const desc = Object.getOwnPropertyDescriptor(target, name);
		if (!desc) return;
		if (desc.get) {
			wrapOrDefineLazy(target, name, (c) => {
				if (
					typeof c === 'function' &&
					(c as { prototype?: object }).prototype
				) {
					fn((c as { prototype: object }).prototype);
				}
				return c;
			});
			return;
		}
		if (
			typeof desc.value === 'function' &&
			(desc.value as { prototype?: object }).prototype
		) {
			fn((desc.value as { prototype: object }).prototype);
		}
	};

	installTagProto('HTMLStyleElement', (p) => {
		mirrorDescriptors(elProto, p, ['disabled', 'type']);
		applyMissingDescriptors(
			p,
			getTagCachedDescs('HTMLStyleElement', () => ({
				disabled: createAttrAccessorDesc('disabled', 'boolean'),
				media: createAttrAccessorDesc('media'),
				type: createAttrAccessorDesc('type'),
				sheet: createSafePropAccessorDesc('sheet', null),
			})),
		);
	});

	installTagProto('HTMLIFrameElement', (p) => {
		mirrorDescriptors(elProto, p, ['src', 'name']);
		applyMissingDescriptors(
			p,
			getTagCachedDescs('HTMLIFrameElement', () => {
				const d: PropertyDescriptorMap = {
					allowFullscreen: createAttrAccessorDesc('allowfullscreen', 'boolean'),
					sandbox: createAttrAccessorDesc('sandbox'),
					contentDocument: createSafePropAccessorDesc('contentDocument', null),
					contentWindow: createSafePropAccessorDesc('contentWindow', null),
					getSVGDocument: methodDesc('getSVGDocument', () => null),
				};
				for (const attr of [
					'src',
					'srcdoc',
					'name',
					'width',
					'height',
					'referrerPolicy',
					'allow',
					'loading',
					'align',
					'scrolling',
					'frameBorder',
					'longDesc',
					'marginHeight',
					'marginWidth',
				]) {
					d[attr] = createAttrAccessorDesc(attr.toLowerCase());
				}
				return d;
			}),
		);
	});

	installTagProto('HTMLScriptElement', (p) => {
		mirrorDescriptors(elProto, p, ['src', 'type', 'textContent', 'innerText']);
		mirrorDescriptors(htmlProto, p, ['textContent', 'innerText']);
		applyMissingDescriptors(
			p,
			getTagCachedDescs('HTMLScriptElement', () => {
				const d: PropertyDescriptorMap = {
					text: {
						get: markNative(
							function getScriptText(this: { textContent?: string }) {
								if (isPrototypeReceiver(this)) {
									throw new TypeError('Illegal invocation');
								}
								return String(this.textContent ?? '');
							},
							'get text',
							0,
						),
						set: markNative(
							function setScriptText(
								this: { textContent?: string },
								value: unknown,
							) {
								if (isPrototypeReceiver(this)) {
									throw new TypeError('Illegal invocation');
								}
								this.textContent = String(value);
							},
							'set text',
							1,
						),
						enumerable: true,
						configurable: true,
					},
				};
				for (const attr of [
					'src',
					'type',
					'charset',
					'crossOrigin',
					'referrerPolicy',
					'fetchPriority',
					'event',
					'htmlFor',
					'integrity',
				]) {
					d[attr] = createAttrAccessorDesc(attr.toLowerCase());
				}
				for (const boolAttr of ['noModule', 'async', 'defer']) {
					d[boolAttr] = createAttrAccessorDesc(
						boolAttr.toLowerCase(),
						'boolean',
					);
				}
				return d;
			}),
		);
	});

	installTagProto('HTMLFormElement', (p) => {
		mirrorDescriptors(elProto, p, ['name', 'elements']);
		applyMissingDescriptors(
			p,
			getTagCachedDescs('HTMLFormElement', () => {
				const d: PropertyDescriptorMap = {
					noValidate: createAttrAccessorDesc('novalidate', 'boolean'),
					relList: createSafePropAccessorDesc('relList', () => []),
					elements: createSafePropAccessorDesc('elements', () => []),
					length: createSafePropAccessorDesc('length', 0),
					checkValidity: methodDesc('checkValidity', () => true),
					reportValidity: methodDesc('reportValidity', () => true),
					requestSubmit: methodDesc('requestSubmit', () => {}),
					reset: methodDesc('reset', () => {}),
					submit: methodDesc('submit', () => {}),
				};
				for (const attr of [
					'acceptCharset',
					'action',
					'autocomplete',
					'enctype',
					'encoding',
					'method',
					'name',
					'target',
					'rel',
				]) {
					d[attr] = createAttrAccessorDesc(
						attr === 'acceptCharset' ? 'accept-charset' : attr.toLowerCase(),
					);
				}
				return d;
			}),
		);
	});

	installTagProto('HTMLInputElement', (p) => {
		mirrorDescriptors(elProto, p, [
			'value',
			'checked',
			'disabled',
			'readOnly',
			'type',
			'name',
			'src',
			'alt',
			'placeholder',
			'form',
		]);
		applyMissingDescriptors(
			p,
			getTagCachedDescs('HTMLInputElement', () => {
				const d: PropertyDescriptorMap = {
					form: createSafePropAccessorDesc('form', null),
					files: createSafePropAccessorDesc('files', null),
					list: createSafePropAccessorDesc('list', null),
					valueAsDate: createSafePropAccessorDesc('valueAsDate', null),
					valueAsNumber: createSafePropAccessorDesc(
						'valueAsNumber',
						Number.NaN,
					),
					willValidate: createSafePropAccessorDesc('willValidate', true),
					validity: createSafePropAccessorDesc('validity', () => ({
						valid: true,
					})),
					validationMessage: createSafePropAccessorDesc(
						'validationMessage',
						'',
					),
					labels: createSafePropAccessorDesc('labels', () => []),
					selectionStart: createSafePropAccessorDesc('selectionStart', 0),
					selectionEnd: createSafePropAccessorDesc('selectionEnd', 0),
					selectionDirection: createSafePropAccessorDesc(
						'selectionDirection',
						'none',
					),
					popoverTargetElement: createSafePropAccessorDesc(
						'popoverTargetElement',
						null,
					),
					webkitEntries: createSafePropAccessorDesc('webkitEntries', () => []),
					checkValidity: methodDesc('checkValidity', () => true),
					reportValidity: methodDesc('reportValidity', () => true),
					select: methodDesc('select', () => {}),
					setCustomValidity: methodDesc('setCustomValidity', () => {}),
					setRangeText: methodDesc('setRangeText', () => {}),
					setSelectionRange: methodDesc('setSelectionRange', () => {}),
					showPicker: methodDesc('showPicker', () => {}),
					stepDown: methodDesc('stepDown', () => {}),
					stepUp: methodDesc('stepUp', () => {}),
				};
				for (const attr of [
					'accept',
					'alt',
					'autocomplete',
					'dirName',
					'formAction',
					'formEnctype',
					'formMethod',
					'formTarget',
					'max',
					'min',
					'name',
					'pattern',
					'placeholder',
					'src',
					'step',
					'type',
					'defaultValue',
					'value',
					'align',
					'useMap',
					'popoverTargetAction',
				]) {
					d[attr] = createAttrAccessorDesc(attr.toLowerCase());
				}
				for (const boolAttr of [
					'defaultChecked',
					'checked',
					'disabled',
					'formNoValidate',
					'multiple',
					'readOnly',
					'required',
					'webkitdirectory',
					'indeterminate',
				]) {
					d[boolAttr] = createAttrAccessorDesc(
						boolAttr.toLowerCase(),
						'boolean',
					);
				}
				for (const [numProp, defVal] of [
					['height', 0],
					['width', 0],
					['maxLength', -1],
					['minLength', -1],
					['size', 20],
				] as const) {
					d[numProp] = createAttrAccessorDesc(
						numProp.toLowerCase(),
						'number',
						defVal,
					);
				}
				return d;
			}),
		);
	});

	installTagProto('HTMLCanvasElement', (p) => {
		reparentCtorProto(
			target.HTMLCanvasElement,
			'HTMLCanvasElement',
			target.HTMLElement,
		);
		applyMissingDescriptors(
			p,
			getTagCachedDescs('HTMLCanvasElement', () => ({
				width: createAttrAccessorDesc('width', 'number', 300),
				height: createAttrAccessorDesc('height', 'number', 150),
				captureStream: methodDesc('captureStream', () => null),
				toBlob: methodDesc('toBlob', (cb?: (b: Blob | null) => void) => {
					if (typeof cb === 'function') cb(null);
				}),
				toDataURL: methodDesc('toDataURL', () => 'data:,'),
				transferControlToOffscreen: methodDesc(
					'transferControlToOffscreen',
					() => null,
				),
			})),
		);
	});
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export function installWorkerBrowserParityApis(
	ctx: BrowserParityContext,
): void {
	const { target } = ctx;
	const registry = new Map<string, AnyCtor>();

	// 1. Resolve or provide core base classes
	const nodeProto =
		ctx.nodeProto ??
		(target.Node as { prototype?: object } | undefined)?.prototype;
	const elementProto =
		ctx.elementProto ??
		(target.Element as { prototype?: object } | undefined)?.prototype;
	const htmlElementProto =
		ctx.htmlElementProto ??
		(target.HTMLElement as { prototype?: object } | undefined)?.prototype;
	const documentProto =
		ctx.documentProto ??
		(target.Document as { prototype?: object } | undefined)?.prototype;

	// Ensure EventTarget, Node, Element, HTMLElement, Document, Event, CSSRule
	// have real configurable `.name` and `Symbol.toStringTag` after minification.
	for (const baseName of [
		'EventTarget',
		'Node',
		'Element',
		'HTMLElement',
		'Document',
		'Event',
		'CustomEvent',
		'UIEvent',
		'CSSRule',
		'DOMException',
		'Animation',
		'AbortController',
		'AbortSignal',
		'ReadableStream',
		'WritableStream',
		'TransformStream',
		'TextDecoderStream',
		'TextEncoderStream',
		'CompressionStream',
		'DecompressionStream',
		'NodeList',
		'HTMLCollection',
	]) {
		const existing = target[baseName];
		if (typeof existing === 'function') {
			markNativePrototype(existing, baseName);
			registry.set(baseName, existing as AnyCtor);
		}
	}

	const getBase = (name: string): AnyCtor | null => {
		const cached = registry.get(name);
		if (cached) return cached;
		const val = target[name];
		if (typeof val === 'function') {
			if (name !== 'Object') {
				markNativePrototype(val, name);
			}
			registry.set(name, val as AnyCtor);
			return val as AnyCtor;
		}
		return null;
	};

	// 2. Singleton prototypes: Navigator, Location, History, Screen, Performance
	installSingletonPrototypes(ctx);

	// 3. Intermediate & missing constructors registered lazily in a single batch
	const lazyBatch: PropertyDescriptorMap = {};
	const queueOrWrapLazyCtor = (name: string, factory: () => AnyCtor): void => {
		const desc = Object.getOwnPropertyDescriptor(target, name);
		if (!desc) {
			lazyBatch[name] = buildLazyDescriptor(target, name, () => {
				const ctor = factory();
				registry.set(name, ctor);
				return ctor;
			});
			return;
		}
		wrapOrDefineLazy(target, name, (existing) => {
			if (typeof existing === 'function') {
				registry.set(name, existing as AnyCtor);
			}
			return existing;
		});
	};

	for (const name of OBJECT_CTORS) {
		queueOrWrapLazyCtor(name, () => makeWebIdlCtor(name, null));
	}

	for (const name of EVENT_TARGET_CTORS) {
		queueOrWrapLazyCtor(name, () =>
			makeWebIdlCtor(name, getBase('EventTarget')),
		);
	}

	for (const name of EVENT_CTORS) {
		queueOrWrapLazyCtor(name, () =>
			makeWebIdlCtor(name, getBase('Event'), 'event'),
		);
	}

	for (const [baseName, names] of SUBCLASS_CTORS) {
		for (const name of names) {
			queueOrWrapLazyCtor(name, () => makeWebIdlCtor(name, getBase(baseName)));
		}
	}

	// Special functional constructors / aliases
	queueOrWrapLazyCtor('Option', () => {
		const HtmlOpt = getBase('HTMLOptionElement') ?? getBase('HTMLElement');
		function Option(
			this: unknown,
			text = '',
			value?: string,
			defaultSelected = false,
			selected = false,
		): object {
			if (!new.target && !(this instanceof Option)) {
				throw new TypeError(
					"Failed to construct 'Option': Please use the 'new' operator",
				);
			}
			const doc = ctx.documentProxy as
				| { createElement?: (tag: string) => Record<string, unknown> }
				| undefined;
			const el =
				doc && typeof doc.createElement === 'function'
					? doc.createElement('option')
					: {};
			if (HtmlOpt?.prototype) setProtoSafe(el, HtmlOpt.prototype);
			el.textContent = String(text);
			if (value !== undefined) el.value = String(value);
			if (defaultSelected) el.defaultSelected = true;
			if (selected) el.selected = true;
			return el;
		}
		if (HtmlOpt?.prototype) {
			Option.prototype = HtmlOpt.prototype;
		}
		markNative(Option, 'Option', 0);
		return Option as unknown as AnyCtor;
	});

	if (!Object.getOwnPropertyDescriptor(target, 'webkitURL')) {
		lazyBatch.webkitURL = buildLazyDescriptor(
			target,
			'webkitURL',
			() => target.URL ?? globalThis.URL,
		);
	}
	if (!Object.getOwnPropertyDescriptor(target, 'WebKitCSSMatrix')) {
		lazyBatch.WebKitCSSMatrix = buildLazyDescriptor(
			target,
			'WebKitCSSMatrix',
			() => getBase('DOMMatrix') ?? getBase('DOMMatrixReadOnly'),
		);
	}
	let hasLazyBatch = false;
	for (const k in lazyBatch) {
		if (Object.prototype.hasOwnProperty.call(lazyBatch, k)) {
			hasLazyBatch = true;
			break;
		}
	}
	if (hasLazyBatch) {
		try {
			Object.defineProperties(target, lazyBatch);
		} catch {
			for (const k in lazyBatch) {
				if (!Object.prototype.hasOwnProperty.call(lazyBatch, k)) continue;
				defineIfMissing(target, k, lazyBatch[k]);
			}
		}
	}

	// 4. Repair existing prototype chains without triggering lazy getters at boot
	const fixProtoLink = (
		ctorName: string,
		parentName: string,
		overrideTag?: string,
	): void => {
		wrapOrDefineLazy(target, ctorName, (ctor) => {
			if (typeof ctor !== 'function') return ctor;
			const parent = getBase(parentName);
			if (parent) {
				reparentCtorProto(ctor, overrideTag ?? ctorName, parent);
			} else {
				markNativePrototype(ctor, overrideTag ?? ctorName);
			}
			return ctor;
		});
	};

	// Direct EventTarget subclasses
	for (const etChild of [
		'Worker',
		'SharedWorker',
		'MessagePort',
		'EventSource',
		'Notification',
		'OffscreenCanvas',
		'RTCPeerConnection',
		'RTCDataChannel',
		'MediaStream',
		'MediaStreamTrack',
	]) {
		fixProtoLink(etChild, 'EventTarget');
	}

	wrapOrDefineLazy(
		target,
		'WebSocket',
		(ctor) => {
			const et = getBase('EventTarget');
			if (typeof ctor === 'function' && et) {
				reparentCtorProto(ctor, 'WebSocket', et);
			} else {
				markNativePrototype(ctor, 'WebSocket');
			}
			return ctor;
		},
		() => {
			const Base = (getBase('EventTarget') ?? Object) as new () => object;
			class WebSocket extends Base {
				static readonly CONNECTING = 0;
				static readonly OPEN = 1;
				static readonly CLOSING = 2;
				static readonly CLOSED = 3;
				constructor() {
					super();
					throw new TypeError('WebSocket is unavailable in this environment');
				}
			}
			defineConstants(WebSocket.prototype, [
				['CONNECTING', 0],
				['OPEN', 1],
				['CLOSING', 2],
				['CLOSED', 3],
			]);
			markNativePrototype(WebSocket, 'WebSocket');
			return WebSocket;
		},
	);

	wrapOrDefineLazy(
		target,
		'WebTransport',
		(ctor) => {
			markNativePrototype(ctor, 'WebTransport');
			return ctor;
		},
		() => {
			class WebTransport {
				constructor() {
					throw new TypeError(
						'WebTransport is unavailable in this environment',
					);
				}
			}
			markNativePrototype(WebTransport, 'WebTransport');
			return WebTransport;
		},
	);

	// Audio / SVG / Geometry / DOM hierarchy repairs
	fixProtoLink('XMLHttpRequest', 'XMLHttpRequestEventTarget');
	fixProtoLink('Text', 'CharacterData');
	fixProtoLink('Comment', 'CharacterData');
	fixProtoLink('Attr', 'Node');
	fixProtoLink('Range', 'AbstractRange');
	fixProtoLink('KeyframeEffect', 'AnimationEffect');
	fixProtoLink('DocumentTimeline', 'AnimationTimeline');
	fixProtoLink('CSSStyleSheet', 'StyleSheet');
	fixProtoLink('CSSMediaRule', 'CSSConditionRule');
	fixProtoLink('HTMLMediaElement', 'HTMLElement');
	fixProtoLink('HTMLAudioElement', 'HTMLMediaElement');
	fixProtoLink('AudioContext', 'BaseAudioContext');
	fixProtoLink('OfflineAudioContext', 'BaseAudioContext');
	fixProtoLink('GainNode', 'AudioNode');
	fixProtoLink('BiquadFilterNode', 'AudioNode');
	fixProtoLink('AnalyserNode', 'AudioNode');
	fixProtoLink('OscillatorNode', 'AudioScheduledSourceNode');

	// Expose real internal parent classes for SVG / Geometry / Audio when accessed
	const linkExistingParent = (
		parentName: string,
		sampleChildName: string,
		grandParentName: string,
	): void => {
		wrapOrDefineLazy(
			target,
			parentName,
			(existing) => {
				const gp = getBase(grandParentName);
				if (gp) reparentCtorProto(existing, parentName, gp);
				return existing;
			},
			() => {
				const child = target[sampleChildName] as AnyCtor | undefined;
				const childProto = child?.prototype;
				const parentProto = childProto
					? (Object.getPrototypeOf(childProto) as {
							constructor?: AnyCtor;
						} | null)
					: null;
				const parentCtor =
					parentProto &&
					parentProto !== Object.prototype &&
					typeof parentProto.constructor === 'function'
						? parentProto.constructor
						: makeWebIdlCtor(parentName, getBase(grandParentName));
				const gp = getBase(grandParentName);
				if (gp) reparentCtorProto(parentCtor, parentName, gp);
				else markNativePrototype(parentCtor, parentName);
				return parentCtor;
			},
		);
	};

	linkExistingParent('DOMRectReadOnly', 'DOMRect', 'Object');
	linkExistingParent('DOMPointReadOnly', 'DOMPoint', 'Object');
	linkExistingParent('DOMMatrixReadOnly', 'DOMMatrix', 'Object');
	linkExistingParent('SVGGraphicsElement', 'SVGSVGElement', 'SVGElement');
	linkExistingParent(
		'SVGGeometryElement',
		'SVGPathElement',
		'SVGGraphicsElement',
	);
	linkExistingParent('BaseAudioContext', 'OfflineAudioContext', 'EventTarget');
	linkExistingParent('AudioNode', 'GainNode', 'EventTarget');
	linkExistingParent('AudioScheduledSourceNode', 'OscillatorNode', 'AudioNode');

	fixProtoLink('DOMRect', 'DOMRectReadOnly');
	fixProtoLink('DOMPoint', 'DOMPointReadOnly');
	fixProtoLink('DOMMatrix', 'DOMMatrixReadOnly');
	fixProtoLink('SVGElement', 'Element');
	fixProtoLink('SVGSVGElement', 'SVGGraphicsElement');
	fixProtoLink('SVGGElement', 'SVGGraphicsElement');
	fixProtoLink('SVGDefsElement', 'SVGGraphicsElement');
	fixProtoLink('SVGUseElement', 'SVGGraphicsElement');
	fixProtoLink('SVGPathElement', 'SVGGeometryElement');

	// Image & Audio legacy factory constructors (share HTMLImageElement / HTMLAudioElement proto)
	wrapOrDefineLazy(target, 'Image', (rawImage) => {
		const HtmlImg = getBase('HTMLImageElement');
		if (typeof rawImage !== 'function' || !HtmlImg) return rawImage;
		const origProto = (rawImage as { prototype?: object }).prototype;
		const imgBaseProto = origProto
			? (Object.getPrototypeOf(origProto) as object | null)
			: null;
		if (
			imgBaseProto &&
			imgBaseProto !== Object.prototype &&
			imgBaseProto !== HtmlImg.prototype
		) {
			copyMissingOwnMembers(imgBaseProto, HtmlImg.prototype);
		}
		const ctor = rawImage as new (w?: number, h?: number) => object;
		function Image(this: unknown, width?: number, height?: number): object {
			if (!new.target && !(this instanceof Image)) {
				throw new TypeError(
					"Failed to construct 'Image': Please use the 'new' operator",
				);
			}
			const el = new ctor(width, height);
			setProtoSafe(el, HtmlImg!.prototype);
			return el;
		}
		Image.prototype = HtmlImg.prototype;
		markNative(Image, 'Image', 0);
		return Image;
	});

	wrapOrDefineLazy(target, 'Audio', (rawAudio) => {
		const HtmlAudio = getBase('HTMLAudioElement');
		if (typeof rawAudio !== 'function' || !HtmlAudio) return rawAudio;
		const ctor = rawAudio as new (src?: string) => object;
		function Audio(this: unknown, src?: string): object {
			if (!new.target && !(this instanceof Audio)) {
				throw new TypeError(
					"Failed to construct 'Audio': Please use the 'new' operator",
				);
			}
			const el = new ctor(src);
			setProtoSafe(el, HtmlAudio!.prototype);
			return el;
		}
		Audio.prototype = HtmlAudio.prototype;
		markNative(Audio, 'Audio', 0);
		return Audio;
	});

	// Fix console [Symbol.toStringTag]
	if (target.console && typeof target.console === 'object') {
		defineIfMissing(target.console as object, Symbol.toStringTag, {
			value: 'console',
			writable: false,
			enumerable: false,
			configurable: true,
		});
	}

	// 5. Core prototype members & constants
	if (nodeProto) {
		installNodeProtoParity(nodeProto, target.Node, ctx.currentUrl);
	}
	if (elementProto && nodeProto) {
		installElementProtoParity(elementProto, nodeProto, target);
	}
	if (htmlElementProto && elementProto) {
		installHtmlElementProtoParity(htmlElementProto, elementProto);
	}
	if (documentProto && elementProto && nodeProto) {
		installDocumentProtoParity(documentProto, elementProto, nodeProto, ctx);
	}
	if (htmlElementProto && elementProto) {
		installSpecificElementProtos(target, elementProto, htmlElementProto);
	}

	const eventProto = (target.Event as { prototype?: object } | undefined)
		?.prototype;
	if (eventProto) {
		const phaseConsts: ReadonlyArray<readonly [string, number]> = [
			['NONE', 0],
			['CAPTURING_PHASE', 1],
			['AT_TARGET', 2],
			['BUBBLING_PHASE', 3],
		];
		defineConstants(eventProto, phaseConsts);
		for (const [k, fb] of [
			['type', ''],
			['target', null],
			['currentTarget', null],
			['eventPhase', 0],
			['bubbles', false],
			['cancelable', false],
			['defaultPrevented', false],
			['composed', false],
			['timeStamp', 0],
		] as const) {
			defineSafePropAccessor(eventProto, k, fb);
		}
		defineSafeComputedAccessor(
			eventProto,
			'srcElement',
			(self) => (self as { target?: unknown }).target ?? null,
		);
		if (!Object.getOwnPropertyDescriptor(eventProto, 'returnValue')) {
			defineIfMissing(eventProto, 'returnValue', {
				get: markNative(
					function getReturnValue(this: { defaultPrevented?: boolean }) {
						if (isPrototypeReceiver(this)) return undefined;
						return !this.defaultPrevented;
					},
					'get returnValue',
					0,
				),
				set: markNative(
					function setReturnValue(
						this: { preventDefault?: () => void },
						value: unknown,
					) {
						if (
							!this ||
							typeof this !== 'object' ||
							isPrototypeReceiver(this)
						) {
							throw new TypeError('Illegal invocation');
						}
						if (!value && typeof this.preventDefault === 'function') {
							this.preventDefault();
						}
					},
					'set returnValue',
					1,
				),
				enumerable: true,
				configurable: true,
			});
		}
		defineNativeMethod(
			eventProto,
			'initEvent',
			function initEvent(
				this: Record<string, unknown>,
				type: string,
				bubbles = false,
				cancelable = false,
			) {
				this.type = String(type);
				this.bubbles = Boolean(bubbles);
				this.cancelable = Boolean(cancelable);
			},
		);
	}

	const customEventProto = (
		target.CustomEvent as { prototype?: object } | undefined
	)?.prototype;
	if (customEventProto) {
		defineSafePropAccessor(customEventProto, 'detail', null);
		defineNativeMethod(
			customEventProto,
			'initCustomEvent',
			function initCustomEvent(
				this: Record<string, unknown>,
				type: string,
				bubbles = false,
				cancelable = false,
				detail: unknown = null,
			) {
				this.type = String(type);
				this.bubbles = Boolean(bubbles);
				this.cancelable = Boolean(cancelable);
				this.detail = detail;
			},
		);
	}

	const xhrProto = (target.XMLHttpRequest as { prototype?: object } | undefined)
		?.prototype;
	if (xhrProto) {
		defineConstants(xhrProto, [
			['UNSENT', 0],
			['OPENED', 1],
			['HEADERS_RECEIVED', 2],
			['LOADING', 3],
			['DONE', 4],
		]);
		for (const [k, fb] of [
			['onreadystatechange', null],
			['readyState', 0],
			['timeout', 0],
			['withCredentials', false],
			['upload', null],
			['responseURL', ''],
			['status', 0],
			['statusText', ''],
			['responseType', ''],
			['response', ''],
			['responseText', ''],
			['responseXML', null],
		] as const) {
			defineSafePropAccessor(xhrProto, k, fb);
		}
	}

	wrapOrDefineLazy(target, 'Range', (r) => {
		if (typeof r === 'function') {
			const rangeConsts: ReadonlyArray<readonly [string, number]> = [
				['START_TO_START', 0],
				['START_TO_END', 1],
				['END_TO_END', 2],
				['END_TO_START', 3],
			];
			defineConstants(r, rangeConsts);
			const rp = (r as { prototype?: object }).prototype;
			if (rp) defineConstants(rp, rangeConsts);
		}
		return r;
	});

	const cssDeclProto = (
		target.CSSStyleDeclaration as { prototype?: object } | undefined
	)?.prototype;
	if (cssDeclProto) {
		defineSafePropAccessor(cssDeclProto, 'parentRule', null);
	}

	const shadowProto = (target.ShadowRoot as { prototype?: object } | undefined)
		?.prototype;
	if (shadowProto) {
		for (const [k, fb] of [
			['mode', 'open'],
			['host', null],
			['delegatesFocus', false],
			['slotAssignment', 'named'],
			['serializable', false],
			['clonable', false],
			['styleSheets', () => []],
			['pointerLockElement', null],
			['fullscreenElement', null],
			['adoptedStyleSheets', () => []],
			['pictureInPictureElement', null],
		] as const) {
			defineSafePropAccessor(shadowProto, k, fb);
		}
		installEventHandlerProps(shadowProto, ['onslotchange'], true);
		defineNativeMethod(shadowProto, 'elementFromPoint', () => null);
		defineNativeMethod(shadowProto, 'elementsFromPoint', () => []);
		defineNativeMethod(shadowProto, 'getAnimations', () => []);
		defineNativeMethod(
			shadowProto,
			'getHTML',
			function getHTML(this: { innerHTML?: string }) {
				return this.innerHTML ?? '';
			},
		);
		if (
			typeof (shadowProto as { setHTMLUnsafe?: unknown }).setHTMLUnsafe !==
			'function'
		) {
			defineNativeMethod(
				shadowProto,
				'setHTMLUnsafe',
				function setHTMLUnsafe(this: { innerHTML?: string }, html: string) {
					this.innerHTML = String(html);
				},
			);
		}
		defineNativeMethod(
			shadowProto,
			'setHTML',
			function setHTML(this: { innerHTML?: string }, html: string) {
				this.innerHTML = String(html);
			},
		);
	}

	const fileProto = (target.File as { prototype?: object } | undefined)
		?.prototype;
	if (fileProto) {
		defineSafePropAccessor(fileProto, 'webkitRelativePath', '');
	}

	const formDataProto = (target.FormData as { prototype?: object } | undefined)
		?.prototype;
	if (formDataProto) {
		const fdParent = Object.getPrototypeOf(formDataProto) as object | null;
		if (fdParent && fdParent !== Object.prototype) {
			copyMissingOwnMembers(fdParent, formDataProto);
		}
	}

	// 6. Missing non-constructor window globals
	if (!cachedWinStaticDescs) {
		const d: PropertyDescriptorMap = {
			event: {
				// WebIDL [Replaceable] attribute: top-level `var event = new CustomEvent(...)`
				// (e.g. WICG focus-visible.js) must shadow the accessor with an own data property.
				get: markNative(() => undefined, 'get event', 0),
				set: markNative(
					function setEvent(this: unknown, value: unknown): void {
						if (!this || typeof this !== 'object') return;
						Object.defineProperty(this, 'event', {
							value,
							writable: true,
							enumerable: true,
							configurable: true,
						});
					},
					'set event',
					1,
				),
				enumerable: true,
				configurable: true,
			},
			reportError: methodDesc(
				'reportError',
				(err: unknown) => {
					const c = (
						globalThis as {
							console?: { error?: (...a: unknown[]) => void };
						}
					).console;
					c?.error?.(err);
				},
				1,
			),
			captureEvents: methodDesc('captureEvents', () => {}, 0),
			releaseEvents: methodDesc('releaseEvents', () => {}, 0),
			find: methodDesc('find', () => false, 0),
			moveBy: methodDesc('moveBy', () => {}, 2),
			moveTo: methodDesc('moveTo', () => {}, 2),
			resizeBy: methodDesc('resizeBy', () => {}, 2),
			resizeTo: methodDesc('resizeTo', () => {}, 2),
			open: methodDesc('open', () => null, 0),
		};
		for (const [k, v] of [
			['status', ''],
			['opener', null],
			['frameElement', null],
			['screenX', 0],
			['screenY', 0],
			['screenLeft', 0],
			['screenTop', 0],
			['crossOriginIsolated', false],
			['originAgentCluster', false],
		] as const) {
			d[k] = { value: v, writable: true, enumerable: true, configurable: true };
		}
		cachedWinStaticDescs = d;
	}
	applyMissingDescriptors(target, cachedWinStaticDescs);

	// Instantiate mutable per-realm globals so realms never share scheduler,
	// documentPictureInPicture, or idle callback timers.
	let idleSeq = 1;
	const idleTimers = new Map<number, ReturnType<typeof setTimeout>>();
	const makeAbortReason = (sig: AbortSignal): unknown => {
		if (sig.reason !== undefined) return sig.reason;
		const DomExCtor = (target.DOMException ??
			(typeof DOMException === 'function' ? DOMException : undefined)) as
			(new (message?: string, name?: string) => Error) | undefined;
		const msg = 'The task was aborted.';
		return DomExCtor
			? new DomExCtor(msg, 'AbortError')
			: Object.assign(new Error(msg), { name: 'AbortError' });
	};
	const perRealmWinDescs: PropertyDescriptorMap = {
		scheduler: {
			value: {
				postTask: markNative(
					(
						cb: () => unknown,
						taskOptions?: { delay?: number; signal?: AbortSignal },
					) => {
						const signal = taskOptions?.signal;
						if (signal?.aborted) {
							return Promise.reject(makeAbortReason(signal));
						}
						const rawDelay = Number(taskOptions?.delay ?? 0);
						if (rawDelay < 0) {
							return Promise.reject(
								new TypeError(
									"Failed to execute 'postTask' on 'Scheduler': delay cannot be negative.",
								),
							);
						}
						const delay =
							Number.isFinite(rawDelay) && rawDelay > 0
								? Math.min(rawDelay, 0x7fffffff)
								: 0;
						if (delay > 0 || signal) {
							return new Promise<unknown>((resolve, reject) => {
								let settled = false;
								let timer: ReturnType<typeof setTimeout> | null = null;
								const cleanup = () => {
									if (signal) {
										signal.removeEventListener('abort', onAbort);
									}
								};
								const onAbort = () => {
									if (settled) return;
									settled = true;
									if (timer !== null) {
										clearTimeout(timer);
										timer = null;
									}
									cleanup();
									reject(makeAbortReason(signal!));
								};
								if (signal) {
									signal.addEventListener('abort', onAbort, { once: true });
								}
								const run = () => {
									if (settled) return;
									settled = true;
									timer = null;
									cleanup();
									try {
										resolve(cb());
									} catch (err) {
										reject(err);
									}
								};
								if (delay > 0) {
									timer = setTimeout(run, delay);
								} else {
									queueMicrotask(run);
								}
							});
						}
						return Promise.resolve().then(cb);
					},
					'postTask',
					1,
				),
				yield: markNative(() => Promise.resolve(), 'yield', 0),
				[Symbol.toStringTag]: 'Scheduler',
			},
			writable: true,
			enumerable: true,
			configurable: true,
		},
		documentPictureInPicture: {
			value: (() => {
				const BaseET = (target.EventTarget ?? EventTarget) as new () => object;
				const pip = new BaseET() as Record<string | symbol, unknown>;
				Object.defineProperties(pip, {
					window: {
						value: null,
						writable: true,
						enumerable: true,
						configurable: true,
					},
					onenter: {
						value: null,
						writable: true,
						enumerable: true,
						configurable: true,
					},
					requestWindow: {
						value: markNative(
							() => Promise.reject(new Error('Document PiP unavailable')),
							'requestWindow',
							0,
						),
						writable: true,
						enumerable: true,
						configurable: true,
					},
					[Symbol.toStringTag]: {
						value: 'DocumentPictureInPicture',
						configurable: true,
					},
				});
				return pip;
			})(),
			writable: true,
			enumerable: true,
			configurable: true,
		},
		requestIdleCallback: methodDesc(
			'requestIdleCallback',
			(
				cb: (deadline: {
					didTimeout: boolean;
					timeRemaining: () => number;
				}) => void,
			) => {
				const id = idleSeq++;
				const timer = setTimeout(() => {
					idleTimers.delete(id);
					if (typeof cb === 'function') {
						cb({ didTimeout: false, timeRemaining: () => 50 });
					}
				}, 0);
				idleTimers.set(id, timer);
				return id;
			},
			1,
		),
		cancelIdleCallback: methodDesc(
			'cancelIdleCallback',
			(id: number) => {
				const timer = idleTimers.get(id);
				if (timer !== undefined) {
					clearTimeout(timer);
					idleTimers.delete(id);
				}
			},
			1,
		),
	};
	applyMissingDescriptors(target, perRealmWinDescs);
	defineLazyProperty(
		target,
		'clientInformation',
		() => ctx.navigatorObj ?? target.navigator ?? null,
		true,
	);

	if (!cachedWinHandlerDescs) {
		cachedWinHandlerDescs = buildEventHandlerDescs(
			[...GLOBAL_EVENT_HANDLERS, ...WINDOW_ONLY_EVENT_HANDLERS],
			null,
		);
	}
	applyMissingDescriptors(target, cachedWinHandlerDescs);
}
