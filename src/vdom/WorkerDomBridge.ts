// Wires a VirtualDocument, ScopedStyleEngine, optional LayoutGeometryCache, and
// virtual fetch into a StompRealm global scope (or plain compartment global) so
// real-world website scripts can execute inside VdomWorkerRuntime without
// touching host globals. Zero side effects on module import.

import { decodeBase64, encodeBase64 } from '../base64';
import { lowerCompartmentScript } from '../realm/compartmentLowerer';
import { VirtualCookieJar } from '../realm/environment';
import { VirtualFileReader, VirtualSelection } from '../realm/mdnWave3Platform';
import { VirtualBlob } from '../realm/mdnWebPlatform';
import {
	registerCompartmentStackSanitizer,
	type StompRealm,
} from '../realm/StompRealm';
import { fastCanonicalOrigin } from '../urlShape';
import type { VirtualHTMLCanvasElement } from './mdnCanvasGraphics';
import {
	VirtualCSS,
	VirtualCSSMediaRule,
	VirtualCSSRule,
	VirtualCSSStyleDeclaration,
	VirtualCSSStyleRule,
	VirtualCSSStyleSheet,
	VirtualMediaList,
} from './mdnCssomObservers';
import {
	VirtualAttr,
	VirtualHTMLCollection,
	VirtualNamedNodeMap,
	VirtualNodeFilter,
	VirtualNodeList,
	VirtualRange,
	VirtualTreeWalker,
	VirtualXMLSerializer,
	type VirtualNodeFilterCallback,
} from './mdnDomCore';
import {
	VirtualCloseEvent,
	VirtualErrorEvent,
	VirtualFocusEvent,
	VirtualHashChangeEvent,
	VirtualInputEvent,
	VirtualKeyboardEvent,
	VirtualMessageEvent,
	VirtualMouseEvent,
	VirtualPointerEvent,
	VirtualPopStateEvent,
	VirtualProgressEvent,
	VirtualPromiseRejectionEvent,
	VirtualStorageEvent,
	VirtualSubmitEvent,
	VirtualUIEvent,
	VirtualWheelEvent,
	type VirtualMouseEventInit,
	type VirtualUIEventInit,
} from './mdnEvents';
import {
	collectFormEntries,
	SANDBOX_TOKENS,
	serializeFormSubmission,
	setDocumentAnchorHook,
	setDocumentFormSubmitHook,
	setDocumentIFrameResolver,
	SVG_TAGS,
	VirtualAttributeTokenList,
	VirtualHTMLAnchorElement,
	VirtualHTMLAudioElement,
	VirtualHTMLButtonElement,
	VirtualHTMLDetailsElement,
	VirtualHTMLDialogElement,
	VirtualHTMLElement,
	VirtualHTMLFormElement,
	VirtualHTMLIFrameElement,
	VirtualHTMLImageElement,
	VirtualHTMLInputElement,
	VirtualHTMLLinkElement,
	VirtualHTMLMetaElement,
	VirtualHTMLOptionElement,
	VirtualHTMLScriptElement,
	VirtualHTMLSelectElement,
	VirtualHTMLSlotElement,
	VirtualHTMLStyleElement,
	VirtualHTMLTableElement,
	VirtualHTMLTemplateElement,
	VirtualHTMLTextAreaElement,
	VirtualHTMLVideoElement,
	VirtualSVGElement,
	type VirtualStyleSheet,
} from './mdnHtmlElements';
import {
	VirtualSVGCircleElement,
	VirtualSVGDefsElement,
	VirtualSVGGElement,
	VirtualSVGGraphicsElement,
	VirtualSVGLineElement,
	VirtualSVGPathElement,
	VirtualSVGPolygonElement,
	VirtualSVGRectElement,
	VirtualSVGSVGElement,
	VirtualSVGTextElement,
	VirtualSVGUseElement,
} from './mdnWebGlSvg';
import type { LayoutGeometryCache } from './MutationRing';
import {
	installNativeToString,
	markNative,
	markNativeObject,
	markNativePrototype,
} from './nativeSpoof';
import {
	evaluateMediaQuery,
	ScopedStyleEngine,
	type ComputedStyleResult,
	type MediaQueryEnv,
} from './ScopedCSS';
import {
	EVENT_PHASE,
	formatGuestCallSites,
	installGlobalEventHandlerProperties,
	isInternalStackFrame,
	isKnownCssStyleProperty,
	markVirtualEventTrusted,
	NODE_TYPE,
	parseHTMLDocument,
	parseHTMLFragment,
	sanitizeGuestStackTrace,
	VirtualAnimation,
	VirtualComment,
	VirtualCustomEvent,
	VirtualDocument,
	VirtualDocumentFragment,
	VirtualDocumentTimeline,
	VirtualElement,
	VirtualEvent,
	VirtualEventTarget,
	VirtualHTMLFormControlsCollection,
	VirtualKeyframeEffect,
	VirtualMutationObserver,
	VirtualNode,
	VirtualRadioNodeList,
	VirtualShadowRoot,
	VirtualStyleDeclaration,
	VirtualSVGAnimatedString,
	VirtualText,
	VirtualToggleEvent,
	VirtualTokenList,
	withScopedStackSanitizer,
	type CallSiteLike,
	type VirtualDOMRect,
	type VirtualEventInit,
	type VirtualGeometryMetrics,
} from './VirtualDOM';
import { createRestrictedWindowProxy } from './WindowProxy';
import { installWorkerBrowserParityApis } from './WorkerBrowserParityApis';
import {
	canvasHostElementMap,
	installWorkerGraphicsMediaApis,
	registerMediaSourceObjectUrl,
	VirtualMediaSource,
	VirtualNodeIterator,
	VirtualXPathResult,
	type WorkerMediaBridge,
} from './WorkerGraphicsMediaApis';
import { installWorkerPlatformApis } from './WorkerPlatformApis';

const BRIDGE_ID_NONCE = Math.random().toString(36).slice(2, 8);
let bridgeIdSeq = 0;

const sharedUtf8Encoder = new TextEncoder();
const BRIDGE_EMPTY_BYTES = new Uint8Array(0);

function encodeBridgeAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len === 0) return BRIDGE_EMPTY_BYTES;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return sharedUtf8Encoder.encode(text);
			out[i] = c;
		}
		return out;
	}
	return sharedUtf8Encoder.encode(text);
}
const sharedUtf8Decoder = new TextDecoder();
// eslint-disable-next-line no-control-regex
const NON_ASCII_UTF8_RE = /[^\u0000-\u007f]/;
let utf8LenScratch: Uint8Array | null = null;

function utf8ByteLength(str: string): number {
	if (!NON_ASCII_UTF8_RE.test(str)) return str.length;
	if (!utf8LenScratch) utf8LenScratch = new Uint8Array(16384);
	let total = 0;
	let pos = 0;
	const len = str.length;
	while (pos < len) {
		const res = sharedUtf8Encoder.encodeInto(
			pos === 0 ? str : str.slice(pos),
			utf8LenScratch,
		);
		total += res.written;
		pos += res.read;
		if (res.read === 0) break;
	}
	return total;
}

const COLLECTION_ITEM_WRAPPED = Symbol('stompCollectionItemWrapped');

const COLLECTION_ITEM_FN = markNative(
	function item(this: unknown[], index: number): unknown {
		const idx = Math.trunc(Number(index));
		if (!Number.isFinite(idx) || idx < 0 || idx >= this.length) {
			return null;
		}
		return this[idx] ?? null;
	},
	'item',
	1,
);

const COLLECTION_NAMED_ITEM_FN = markNative(
	function namedItem(this: unknown[], name: string): unknown {
		const key = String(name ?? '');
		if (!key) return null;
		for (let i = 0; i < this.length; i++) {
			const entry = this[i] as
				{ getAttribute?: (attr: string) => string | null } | undefined;
			if (
				entry &&
				typeof entry.getAttribute === 'function' &&
				(entry.getAttribute('id') === key || entry.getAttribute('name') === key)
			) {
				return this[i];
			}
		}
		return null;
	},
	'namedItem',
	1,
);

const COLLECTION_ITEM_DESC: PropertyDescriptor = {
	value: COLLECTION_ITEM_FN,
	writable: true,
	enumerable: false,
	configurable: true,
};

const COLLECTION_NAMED_ITEM_DESC: PropertyDescriptor = {
	value: COLLECTION_NAMED_ITEM_FN,
	writable: true,
	enumerable: false,
	configurable: true,
};

const EMPTY_COLLECTION: unknown[] = (() => {
	const arr: unknown[] = [];
	Object.defineProperty(arr, 'item', COLLECTION_ITEM_DESC);
	return Object.freeze(arr) as unknown as unknown[];
})();

const EMPTY_NAMED_COLLECTION: unknown[] = (() => {
	const arr: unknown[] = [];
	Object.defineProperty(arr, 'item', COLLECTION_ITEM_DESC);
	Object.defineProperty(arr, 'namedItem', COLLECTION_NAMED_ITEM_DESC);
	return Object.freeze(arr) as unknown as unknown[];
})();

function attachCollectionItemMethods<T>(list: T[], withNamedItem = false): T[] {
	if (!Array.isArray(list)) return list;
	const needsItem = typeof (list as { item?: unknown }).item !== 'function';
	const needsNamedItem =
		withNamedItem &&
		typeof (list as { namedItem?: unknown }).namedItem !== 'function';
	if (!needsItem && !needsNamedItem) return list;
	let target = list;
	if (!Object.isExtensible(list)) {
		// Childless VirtualNode.childNodes returns the shared frozen EMPTY_CHILD_NODES;
		// return a pre-bound frozen empty collection instead of mutating it in place.
		if (list.length === 0) {
			return (withNamedItem ? EMPTY_NAMED_COLLECTION : EMPTY_COLLECTION) as T[];
		}
		target = list.slice();
	}
	if (needsItem) {
		Object.defineProperty(target, 'item', COLLECTION_ITEM_DESC);
	}
	if (needsNamedItem) {
		Object.defineProperty(target, 'namedItem', COLLECTION_NAMED_ITEM_DESC);
	}
	return target;
}

function wrapCollectionGetter(
	proto: object,
	propName: string,
	withNamedItem: boolean,
): void {
	const desc = Object.getOwnPropertyDescriptor(proto, propName);
	if (
		!desc?.get ||
		desc.configurable === false ||
		(desc.get as unknown as Record<symbol, boolean>)[COLLECTION_ITEM_WRAPPED]
	) {
		return;
	}
	const origGet = desc.get;
	const wrappedGet = markNative(
		function wrappedCollectionGetter(this: unknown): unknown {
			const res = origGet.call(this);
			return Array.isArray(res)
				? attachCollectionItemMethods(res, withNamedItem)
				: res;
		},
		`get ${propName}`,
		0,
	);
	(wrappedGet as unknown as Record<symbol, boolean>)[COLLECTION_ITEM_WRAPPED] =
		true;
	Object.defineProperty(proto, propName, {
		configurable: true,
		enumerable: desc.enumerable ?? true,
		get: wrappedGet,
	});
}

function wrapCollectionMethod(
	proto: object,
	methodName: string,
	withNamedItem: boolean,
): void {
	const desc = Object.getOwnPropertyDescriptor(proto, methodName);
	if (
		!desc ||
		typeof desc.value !== 'function' ||
		desc.configurable === false ||
		(desc.value as unknown as Record<symbol, boolean>)[COLLECTION_ITEM_WRAPPED]
	) {
		return;
	}
	const origFn = desc.value as (...args: unknown[]) => unknown;
	const wrappedFn = markNative(
		function wrappedCollectionMethod(
			this: unknown,
			...args: unknown[]
		): unknown {
			const res = origFn.apply(this, args);
			return Array.isArray(res)
				? attachCollectionItemMethods(res, withNamedItem)
				: res;
		},
		methodName,
		origFn.length,
	);
	(wrappedFn as unknown as Record<symbol, boolean>)[COLLECTION_ITEM_WRAPPED] =
		true;
	Object.defineProperty(proto, methodName, {
		configurable: true,
		enumerable: desc.enumerable ?? false,
		writable: desc.writable ?? true,
		value: wrappedFn,
	});
}

function extractPostMessageTransfer(
	targetOriginOrOptions:
		| string
		| { targetOrigin?: string; transfer?: readonly unknown[] }
		| undefined,
	transfer?: readonly unknown[],
): readonly unknown[] {
	if (Array.isArray(transfer)) return transfer;
	if (
		targetOriginOrOptions &&
		typeof targetOriginOrOptions === 'object' &&
		Array.isArray(targetOriginOrOptions.transfer)
	) {
		return targetOriginOrOptions.transfer;
	}
	return [];
}

function extractTransferredPorts(
	transferList: readonly unknown[],
): readonly unknown[] {
	const len = transferList.length;
	if (len === 0) return [];
	if (len === 1) {
		const item = transferList[0];
		return item !== null &&
			typeof item === 'object' &&
			typeof (item as { postMessage?: unknown }).postMessage === 'function'
			? [item]
			: [];
	}
	let out: unknown[] | null = null;
	for (let i = 0; i < len; i++) {
		const item = transferList[i];
		if (
			item !== null &&
			typeof item === 'object' &&
			typeof (item as { postMessage?: unknown }).postMessage === 'function'
		) {
			if (out === null) out = [item];
			else out.push(item);
		}
	}
	return out ?? [];
}

export interface WorkerNavigateInfo {
	method?: string;
	body?: string | null;
	contentType?: string;
	target?: string;
	targetNodeId?: number;
}

export interface WorkerAdSlotInfo {
	element: VirtualElement;
	nodeId: number;
	selector: string;
	tagName: string;
	id: string;
	className: string;
}

function isYoutubeAdSlotTag(tag: string): boolean {
	switch (tag.length) {
		case 16:
			return tag === 'ad-slot-renderer';
		case 20:
			return tag === 'ytd-ad-slot-renderer';
		case 23:
			return tag === 'ytd-display-ad-renderer';
		case 27:
			return (
				tag === 'ytd-banner-promo-renderer' ||
				tag === 'ytd-promoted-video-renderer'
			);
		case 31:
			return tag === 'ytd-in-feed-ad-layout-renderer';
		case 32:
			return tag === 'ytd-action-companion-ad-renderer';
		case 34:
			return (
				tag === 'ytd-promoted-sparkles-web-renderer' ||
				tag === 'ytm-promoted-sparkles-web-renderer'
			);
		case 35:
			return tag === 'ytd-compact-promoted-video-renderer';
		default:
			return false;
	}
}

function isAdContainerId(id: string): boolean {
	const len = id.length;
	if (len < 7) return false;
	const c0 = id.charCodeAt(0) | 32;
	if (c0 === 97) {
		if ((id.charCodeAt(1) | 32) !== 100) return false;
		const sep = id.charCodeAt(2);
		if (sep !== 45 && sep !== 95) return false;
		return (
			(id.charCodeAt(3) | 32) === 115 &&
			(id.charCodeAt(4) | 32) === 108 &&
			(id.charCodeAt(5) | 32) === 111 &&
			(id.charCodeAt(6) | 32) === 116
		);
	}
	if (c0 === 100) {
		return (
			len >= 10 &&
			(id.charCodeAt(1) | 32) === 105 &&
			(id.charCodeAt(2) | 32) === 118 &&
			id.charCodeAt(3) === 45 &&
			(id.charCodeAt(4) | 32) === 103 &&
			(id.charCodeAt(5) | 32) === 112 &&
			(id.charCodeAt(6) | 32) === 116 &&
			id.charCodeAt(7) === 45 &&
			(id.charCodeAt(8) | 32) === 97 &&
			(id.charCodeAt(9) | 32) === 100
		);
	}
	if (c0 === 103) {
		return (
			len >= 17 &&
			(id.charCodeAt(1) | 32) === 111 &&
			(id.charCodeAt(2) | 32) === 111 &&
			(id.charCodeAt(3) | 32) === 103 &&
			(id.charCodeAt(4) | 32) === 108 &&
			(id.charCodeAt(5) | 32) === 101 &&
			id.charCodeAt(6) === 95 &&
			(id.charCodeAt(7) | 32) === 97 &&
			(id.charCodeAt(8) | 32) === 100 &&
			(id.charCodeAt(9) | 32) === 115 &&
			id.charCodeAt(10) === 95 &&
			(id.charCodeAt(11) | 32) === 105 &&
			(id.charCodeAt(12) | 32) === 102 &&
			(id.charCodeAt(13) | 32) === 114 &&
			(id.charCodeAt(14) | 32) === 97 &&
			(id.charCodeAt(15) | 32) === 109 &&
			(id.charCodeAt(16) | 32) === 101
		);
	}
	return false;
}

function isNotCondition(expr: string): boolean {
	if (expr.length < 4) return false;
	if (
		(expr.charCodeAt(0) | 32) !== 110 ||
		(expr.charCodeAt(1) | 32) !== 111 ||
		(expr.charCodeAt(2) | 32) !== 116
	) {
		return false;
	}
	const c3 = expr.charCodeAt(3);
	if (c3 > 127) return /\s/.test(expr[3]);
	return c3 === 32 || (c3 >= 9 && c3 <= 13);
}

function isSelectorCall(expr: string): boolean {
	if (expr.length < 9) return false;
	if (
		(expr.charCodeAt(0) | 32) !== 115 ||
		(expr.charCodeAt(1) | 32) !== 101 ||
		(expr.charCodeAt(2) | 32) !== 108 ||
		(expr.charCodeAt(3) | 32) !== 101 ||
		(expr.charCodeAt(4) | 32) !== 99 ||
		(expr.charCodeAt(5) | 32) !== 116 ||
		(expr.charCodeAt(6) | 32) !== 111 ||
		(expr.charCodeAt(7) | 32) !== 114
	) {
		return false;
	}
	let i = 8;
	while (i < expr.length) {
		const c = expr.charCodeAt(i);
		if (c === 40) return true;
		if (c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(expr[i]))) {
			i++;
		} else {
			return false;
		}
	}
	return false;
}

function isBase64DataUrlHeader(header: string): boolean {
	let idx = header.indexOf(';');
	while (idx !== -1) {
		if (
			idx + 6 < header.length &&
			(header.charCodeAt(idx + 1) | 32) === 98 &&
			(header.charCodeAt(idx + 2) | 32) === 97 &&
			(header.charCodeAt(idx + 3) | 32) === 115 &&
			(header.charCodeAt(idx + 4) | 32) === 101 &&
			header.charCodeAt(idx + 5) === 54 &&
			header.charCodeAt(idx + 6) === 52 &&
			(idx + 7 === header.length || header.charCodeAt(idx + 7) === 59)
		) {
			return true;
		}
		idx = header.indexOf(';', idx + 1);
	}
	return false;
}

export function detectAdSlotElement(el: VirtualElement): string | null {
	const localName = el.localName;
	if (isYoutubeAdSlotTag(localName)) return localName;
	const attrs = (el as unknown as { attrs?: Map<string, string> | null }).attrs;
	if (attrs !== undefined) {
		if (attrs === null || attrs.size === 0) return null;
		if (el.namespaceURI === 'http://www.w3.org/1999/xhtml') {
			if (attrs.has('data-stomp-ad-slot')) return '[data-stomp-ad-slot]';
			if (attrs.has('data-ad-slot')) return '[data-ad-slot]';
			if (attrs.has('data-ad-client')) return '[data-ad-client]';
			if (attrs.has('data-ad')) return '[data-ad]';
			if (attrs.has('data-google-query-id')) return '[data-google-query-id]';
			const cls = attrs.get('class');
			if (cls && cls.indexOf('a') !== -1) {
				if (cls.indexOf('adsbygoogle') !== -1 && el.hasClass('adsbygoogle')) {
					return localName === 'ins' ? 'ins.adsbygoogle' : '.adsbygoogle';
				}
				if (cls.indexOf('ad-slot') !== -1 && el.hasClass('ad-slot')) {
					return '.ad-slot';
				}
				if (cls.indexOf('ad-container') !== -1 && el.hasClass('ad-container')) {
					return '.ad-container';
				}
			}
			const id = attrs.get('id');
			if (id && isAdContainerId(id)) {
				return `#${id}`;
			}
			return null;
		}
	}
	if (el.hasAttribute('data-stomp-ad-slot')) return '[data-stomp-ad-slot]';
	if (el.hasAttribute('data-ad-slot')) return '[data-ad-slot]';
	if (el.hasAttribute('data-ad-client')) return '[data-ad-client]';
	if (el.hasAttribute('data-ad')) return '[data-ad]';
	if (el.hasAttribute('data-google-query-id')) return '[data-google-query-id]';
	if (localName === 'ins' && el.hasClass('adsbygoogle')) {
		return 'ins.adsbygoogle';
	}
	if (el.hasClass('adsbygoogle')) return '.adsbygoogle';
	if (el.hasClass('ad-slot')) return '.ad-slot';
	if (el.hasClass('ad-container')) return '.ad-container';
	const id = el.id;
	if (id && isAdContainerId(id)) {
		return `#${id}`;
	}
	return null;
}

export interface WorkerDialogRequest {
	type: 'alert' | 'confirm' | 'prompt';
	message: string;
	defaultValue?: string;
}

export type WorkerDialogHandler = (
	req: WorkerDialogRequest,
) => boolean | string | null | void;

export interface WorkerOpenRequest {
	url: string;
	target: string;
	features: string;
	noopener: boolean;
	noreferrer: boolean;
	popupId?: string;
}

export interface HostScreenMetadata {
	width?: number;
	height?: number;
	availWidth?: number;
	availHeight?: number;
	colorDepth?: number;
	pixelDepth?: number;
}

export interface PopupWindowProxy {
	readonly window: PopupWindowProxy;
	readonly self: PopupWindowProxy;
	readonly frames: PopupWindowProxy;
	readonly parent: PopupWindowProxy;
	readonly top: PopupWindowProxy;
	readonly opener: unknown;
	readonly length: number;
	readonly closed: boolean;
	location: {
		href: string;
		replace(url: string): void;
	};
	postMessage(
		message: unknown,
		targetOriginOrOptions?:
			string | { targetOrigin?: string; transfer?: unknown[] },
		transfer?: unknown[],
	): void;
	close(): void;
	focus(): void;
	blur(): void;
	[key: string]: unknown;
}

export interface WorkerBinaryFetchResult {
	status: number;
	statusText: string;
	url: string;
	headers: Record<string, string>;
	body: Uint8Array;
	/** Optional live incremental body stream for streaming HTTP responses (SSE, chunked AI Mode, `_fmt:prog`). */
	bodyStream?: ReadableStream<Uint8Array>;
}

export interface WorkerBinaryFetchInit {
	method?: string;
	headers?: Record<string, string>;
	body?: string | Uint8Array;
	credentials?: RequestCredentials;
	redirect?: RequestRedirect;
	mode?: string;
	dest?: string;
	referrer?: string;
	referrerPolicy?: ReferrerPolicy;
	signal?: AbortSignal;
	stream?: boolean;
}

export type WorkerBinaryFetchFn = (
	url: string,
	init?: WorkerBinaryFetchInit,
) => Promise<WorkerBinaryFetchResult>;

export interface WorkerWebSocketBridge {
	open(wsId: number, url: string, protocols?: string | string[]): void;
	send(wsId: number, data: string | Uint8Array): void;
	close(wsId: number, code?: number, reason?: string): void;
	onEvent(cb: (ev: Record<string, unknown>) => void): () => void;
}

export interface WorkerDomBridgeOptions {
	doc: VirtualDocument;
	styleEngine: ScopedStyleEngine;
	geometryCache?: LayoutGeometryCache;
	getExtendedLayout?: (
		nodeId: number,
	) => Partial<VirtualGeometryMetrics> | undefined;
	syncLayout?: (nodeId: number) => VirtualGeometryMetrics | null;
	mediaBridge?: WorkerMediaBridge;
	url: string;
	origin: string;
	fetchFn?: typeof fetch;
	binaryFetchFn?: WorkerBinaryFetchFn;
	wsBridge?: WorkerWebSocketBridge;
	onNavigate?: (url: string, info?: WorkerNavigateInfo) => void;
	onFormSubmit?: (
		form: VirtualElement,
		submitter?: VirtualElement | null,
	) => void;
	onUrlChange?: (url: string, meta?: { replace?: boolean }) => void;
	onTitleChange?: (title: string) => void;
	onFlushMutations?: () => void;
	initialCookies?: string;
	cookieJar?: VirtualCookieJar;
	onCookieChange?: (cookieStr: string, rawCookie?: string) => void;
	onAdSlot?: (slot: WorkerAdSlotInfo) => void;
	onOpen?: (req: WorkerOpenRequest) => void;
	onClose?: () => void;
	hasOpener?: boolean;
	onOpenerPostMessage?: (
		data: unknown,
		targetOrigin: string,
		transfer?: readonly unknown[],
	) => void;
	onPopupPostMessage?: (
		popupId: string,
		data: unknown,
		targetOrigin: string,
		transfer?: readonly unknown[],
	) => void;
	onPopupClose?: (popupId: string) => void;
	onPopupFocus?: (popupId: string) => void;
	onPopupNavigate?: (popupId: string, url: string) => void;
	onPostMessage?: (
		data: unknown,
		targetOrigin: string,
		transfer?: readonly unknown[],
	) => void;
	isChildFrame?: boolean;
	parentOrigin?: string;
	windowName?: string;
	referrer?: string;
	ancestorOrigins?: readonly string[];
	getSiblingFrames?: () => readonly {
		nodeId: number;
		name: string;
		origin: string;
	}[];
	onSiblingPostMessage?: (
		targetNodeId: number,
		targetFrameName: string,
		message: unknown,
		targetOriginOrOptions?:
			string | { targetOrigin?: string; transfer?: readonly unknown[] },
		transfer?: readonly unknown[],
	) => void;
	onIFramePostMessage?: (
		nodeId: number,
		message: unknown,
		targetOriginOrOptions?:
			string | { targetOrigin?: string; transfer?: readonly unknown[] },
		transfer?: readonly unknown[],
	) => boolean;
	onDocumentWriteClose?: (html: string) => void;
	onChildFrameDocumentWrite?: (nodeId: number, html: string) => void;
	onParentPostMessage?: (
		message: unknown,
		targetOriginOrOptions?:
			string | { targetOrigin?: string; transfer?: readonly unknown[] },
		transfer?: readonly unknown[],
	) => void;
	createChildRealm?: (url: string, origin: string) => StompRealm | null;
	onBroadcast?: (channel: string, data: unknown) => void;
	onObserveLayout?: (nodeId: number, observe: boolean) => void;
	onDialog?: WorkerDialogHandler;
	opener?: unknown;
	parent?: unknown;
	top?: unknown;
	frameElement?: VirtualElement | null;
	getDefaultView?: () => unknown;
	innerWidth?: number;
	innerHeight?: number;
	devicePixelRatio?: number;
	colorScheme?: 'light' | 'dark';
	userAgent?: string;
	language?: string;
	languages?: readonly string[];
	platform?: string;
	hardwareConcurrency?: number;
	deviceMemory?: number;
	maxTouchPoints?: number;
	screen?: HostScreenMetadata;
	hostMseCodecs?: Record<string, boolean>;
}

export interface WorkerDomBridgeHandle {
	readonly document: VirtualDocument;
	readonly windowProxy?: unknown;
	setCurrentScript(script: VirtualElement | null): void;
	setViewport(width: number, height: number, dpr?: number): void;
	notifyLayoutChanged?(): void;
	setScroll?(x: number, y: number): void;
	setUrl(url: string): void;
	setHasOpener?(hasOpener: boolean): void;
	notifyPopupClosed?(popupId: string): void;
	notifyPopupNavigated?(popupId: string, url: string): void;
	dispatchPopupMessage?(
		popupId: string,
		data: unknown,
		sourceOrigin?: string,
	): void;
	dispatchOpenerMessage?(data: unknown, sourceOrigin?: string): void;
	resolveBlobUrl?(url: string): Blob | undefined;
	dispatchBroadcast(channel: string, data: unknown): void;
	dispatchMessage(
		data: unknown,
		sourceOrigin?: string,
		source?: unknown,
		ports?: readonly unknown[],
	): void;
	getIFrameContentWindowById?(nodeId: number): unknown;
	getParentWindowProxy?(): unknown;
	getSiblingWindowProxy?(nodeId: number): unknown;
	handleForwardedEvent?(ev: Record<string, unknown>): boolean;
	releaseCanvas?(nodeId: number): void;
	isLayoutObserved?(nodeId: number): boolean;
	markLayoutDirty?(nodeId: number): void;
	markLayoutCleanVersion?(): void;
	syncHostImageState?(
		nodeId: number,
		state: {
			loaded: boolean;
			naturalWidth: number;
			naturalHeight: number;
			src?: string;
		},
	): void;
	dispose(): void;
}

export interface CustomElementConstructorLike {
	new (...args: unknown[]): VirtualElement & {
		connectedCallback?: () => void;
		disconnectedCallback?: () => void;
		attributeChangedCallback?: (
			name: string,
			oldValue: string | null,
			newValue: string | null,
		) => void;
	};
	observedAttributes?: string[];
}

export interface ResizeObserverEntryLike {
	readonly target: VirtualElement;
	readonly contentRect: VirtualDOMRect;
	readonly borderBoxSize: ReadonlyArray<{
		readonly inlineSize: number;
		readonly blockSize: number;
	}>;
	readonly contentBoxSize: ReadonlyArray<{
		readonly inlineSize: number;
		readonly blockSize: number;
	}>;
	readonly devicePixelContentBoxSize?: ReadonlyArray<{
		readonly inlineSize: number;
		readonly blockSize: number;
	}>;
}

export interface IntersectionObserverInitLike {
	root?: VirtualElement | VirtualDocument | null;
	rootMargin?: string;
	threshold?: number | number[];
}

export interface IntersectionObserverEntryLike {
	readonly target: VirtualElement;
	readonly boundingClientRect: VirtualDOMRect;
	readonly intersectionRect: VirtualDOMRect;
	readonly rootBounds: VirtualDOMRect;
	readonly isIntersecting: boolean;
	readonly intersectionRatio: number;
	readonly time: number;
}

interface HistoryEntry {
	state: unknown;
	url: string;
}

interface BridgeTouchEventInit extends VirtualUIEventInit {
	touches?: readonly unknown[];
	targetTouches?: readonly unknown[];
	changedTouches?: readonly unknown[];
	altKey?: boolean;
	metaKey?: boolean;
	ctrlKey?: boolean;
	shiftKey?: boolean;
}

class BridgeTouchEvent extends VirtualUIEvent {
	readonly touches: readonly unknown[];
	readonly targetTouches: readonly unknown[];
	readonly changedTouches: readonly unknown[];
	readonly altKey: boolean;
	readonly metaKey: boolean;
	readonly ctrlKey: boolean;
	readonly shiftKey: boolean;

	constructor(type: string, init: BridgeTouchEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		const touches = opts.touches;
		const targetTouches = opts.targetTouches;
		const changedTouches = opts.changedTouches;
		this.touches = Object.freeze(touches ? touches.slice() : []);
		this.targetTouches = Object.freeze(
			targetTouches ? targetTouches.slice() : [],
		);
		this.changedTouches = Object.freeze(
			changedTouches ? changedTouches.slice() : [],
		);
		this.altKey = Boolean(opts.altKey);
		this.metaKey = Boolean(opts.metaKey);
		this.ctrlKey = Boolean(opts.ctrlKey);
		this.shiftKey = Boolean(opts.shiftKey);
	}
}

interface BridgePageTransitionEventInit extends VirtualEventInit {
	persisted?: boolean;
}

class BridgePageTransitionEvent extends VirtualEvent {
	readonly persisted: boolean;

	constructor(type: string, init: BridgePageTransitionEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.persisted = Boolean(opts.persisted);
	}
}

export interface BridgeAnimationEventInit extends VirtualEventInit {
	animationName?: string;
	elapsedTime?: number;
	pseudoElement?: string;
}

export class BridgeAnimationEvent extends VirtualEvent {
	readonly animationName: string;
	readonly elapsedTime: number;
	readonly pseudoElement: string;

	constructor(type: string, init: BridgeAnimationEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		const animationName = opts.animationName;
		const elapsedTime = opts.elapsedTime;
		const pseudoElement = opts.pseudoElement;
		this.animationName =
			animationName !== undefined ? String(animationName) : '';
		this.elapsedTime = elapsedTime !== undefined ? Number(elapsedTime) : 0;
		this.pseudoElement =
			pseudoElement !== undefined ? String(pseudoElement) : '';
	}
}

export interface BridgeTransitionEventInit extends VirtualEventInit {
	propertyName?: string;
	elapsedTime?: number;
	pseudoElement?: string;
}

export class BridgeTransitionEvent extends VirtualEvent {
	readonly propertyName: string;
	readonly elapsedTime: number;
	readonly pseudoElement: string;

	constructor(type: string, init: BridgeTransitionEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		const propertyName = opts.propertyName;
		const elapsedTime = opts.elapsedTime;
		const pseudoElement = opts.pseudoElement;
		this.propertyName = propertyName !== undefined ? String(propertyName) : '';
		this.elapsedTime = elapsedTime !== undefined ? Number(elapsedTime) : 0;
		this.pseudoElement =
			pseudoElement !== undefined ? String(pseudoElement) : '';
	}
}

function normalizeDataTransferFormat(format: string): string {
	switch (format) {
		case 'text':
		case 'text/plain':
			return 'text/plain';
		case 'url':
		case 'text/uri-list':
			return 'text/uri-list';
		case 'text/html':
		case 'application/json':
		case 'files':
			return format;
	}
	const lower = String(format).trim().toLowerCase();
	if (lower === 'text') return 'text/plain';
	if (lower === 'url') return 'text/uri-list';
	return lower;
}

export class BridgeDataTransferItem {
	readonly kind: 'string' | 'file';
	readonly type: string;
	private readonly _data: string | null;
	private readonly _file: File | null;

	constructor(kind: 'string', type: string, data: string);
	constructor(kind: 'file', type: string, file: File);
	constructor(kind: 'string' | 'file', type: string, payload: string | File) {
		this.kind = kind;
		this.type = type;
		if (kind === 'string') {
			this._data = String(payload);
			this._file = null;
		} else {
			this._data = null;
			this._file = payload as File;
		}
	}

	getAsString(callback: ((data: string) => void) | null | undefined): void {
		if (this.kind !== 'string' || typeof callback !== 'function') return;
		const val = this._data ?? '';
		queueMicrotask(() => callback(val));
	}

	getAsFile(): File | null {
		return this.kind === 'file' ? this._file : null;
	}

	/** @internal */
	_getStringSync(): string {
		return this._data ?? '';
	}
}

export class BridgeDataTransferItemList {
	private readonly _items: BridgeDataTransferItem[] = [];
	private readonly _onChange?: () => void;

	constructor(onChange?: () => void) {
		this._onChange = onChange;
		return new Proxy(this, {
			get(target, prop, receiver) {
				if (typeof prop === 'string' && prop.length > 0) {
					const idx = parseStyleSheetListIndex(prop);
					if (idx >= 0) return target._items[idx];
				}
				return Reflect.get(target, prop, receiver);
			},
		});
	}

	get length(): number {
		return this._items.length;
	}

	add(data: string | File, type?: string): BridgeDataTransferItem | null {
		if (typeof data === 'string') {
			const mime = normalizeDataTransferFormat(type ?? 'text/plain');
			for (const existing of this._items) {
				if (existing.kind === 'string' && existing.type === mime) {
					throw createBridgeDOMException(
						`Failed to execute 'add' on 'DataTransferItemList': An item already exists for type '${mime}'.`,
						'NotSupportedError',
					);
				}
			}
			const item = new BridgeDataTransferItem('string', mime, data);
			this._items.push(item);
			this._onChange?.();
			return item;
		}
		if (data && typeof data === 'object') {
			const file = data as File;
			const mime = typeof file.type === 'string' ? file.type : '';
			const item = new BridgeDataTransferItem('file', mime, file);
			this._items.push(item);
			this._onChange?.();
			return item;
		}
		return null;
	}

	remove(index: number): void {
		const raw = Number(index);
		if (!Number.isFinite(raw)) return;
		const idx = Math.trunc(raw);
		if (idx < 0 || idx >= this._items.length) return;
		this._items.splice(idx, 1);
		this._onChange?.();
	}

	clear(): void {
		this._items.length = 0;
		this._onChange?.();
	}

	/** @internal */
	_all(): readonly BridgeDataTransferItem[] {
		return this._items;
	}

	/** @internal */
	_setString(format: string, value: string): void {
		const mime = normalizeDataTransferFormat(format);
		const existingIdx = this._items.findIndex(
			(it) => it.kind === 'string' && it.type === mime,
		);
		const item = new BridgeDataTransferItem('string', mime, String(value));
		if (existingIdx >= 0) {
			this._items[existingIdx] = item;
		} else {
			this._items.push(item);
		}
	}

	/** @internal */
	_deleteString(format?: string): void {
		if (format === undefined) {
			const items = this._items;
			let write = 0;
			for (let i = 0; i < items.length; i++) {
				const it = items[i];
				if (it.kind !== 'string') {
					if (write !== i) items[write] = it;
					write++;
				}
			}
			if (write !== items.length) items.length = write;
			return;
		}
		const mime = normalizeDataTransferFormat(format);
		const idx = this._items.findIndex(
			(it) => it.kind === 'string' && it.type === mime,
		);
		if (idx >= 0) this._items.splice(idx, 1);
	}

	[Symbol.iterator](): IterableIterator<BridgeDataTransferItem> {
		return this._items[Symbol.iterator]();
	}
}

function isValidEffectAllowed(v: string): boolean {
	switch (v) {
		case 'none':
		case 'copy':
		case 'copyLink':
		case 'copyMove':
		case 'link':
		case 'linkMove':
		case 'move':
		case 'all':
		case 'uninitialized':
			return true;
		default:
			return false;
	}
}

export class BridgeDataTransfer {
	private _dropEffect: 'none' | 'copy' | 'link' | 'move' = 'none';
	private _effectAllowed = 'uninitialized';
	readonly items: BridgeDataTransferItemList;

	get dropEffect(): 'none' | 'copy' | 'link' | 'move' {
		return this._dropEffect;
	}

	set dropEffect(value: string) {
		const v = String(value);
		if (v === 'none' || v === 'copy' || v === 'link' || v === 'move') {
			this._dropEffect = v as 'none' | 'copy' | 'link' | 'move';
		}
	}

	get effectAllowed(): string {
		return this._effectAllowed;
	}

	set effectAllowed(value: string) {
		const v = String(value);
		if (isValidEffectAllowed(v)) {
			this._effectAllowed = v;
		}
	}

	constructor() {
		this.items = new BridgeDataTransferItemList();
	}

	get types(): readonly string[] {
		const out: string[] = [];
		let hasFiles = false;
		for (const item of this.items._all()) {
			if (item.kind === 'file') {
				hasFiles = true;
			} else if (!out.includes(item.type)) {
				out.push(item.type);
			}
		}
		if (hasFiles && !out.includes('Files')) {
			out.push('Files');
		}
		return Object.freeze(out);
	}

	get files(): readonly File[] {
		const out: File[] = [];
		for (const item of this.items._all()) {
			const f = item.getAsFile();
			if (f) out.push(f);
		}
		return out;
	}

	setData(format: string, data: string): void {
		this.items._setString(format, String(data));
	}

	getData(format: string): string {
		const rawFormat = String(format).toLowerCase();
		const trimmed = rawFormat.trim();
		const mime =
			trimmed === 'text'
				? 'text/plain'
				: trimmed === 'url'
					? 'text/uri-list'
					: trimmed;
		for (const item of this.items._all()) {
			if (item.kind === 'string' && item.type === mime) {
				const value = item._getStringSync() ?? '';
				// Per HTML 6.7.6, getData('url') returns the first non-comment,
				// non-empty line from text/uri-list while getData('text/uri-list')
				// returns the raw value.
				if (rawFormat === 'url') {
					const len = value.length;
					let pos = 0;
					while (pos < len) {
						let nl = value.indexOf('\n', pos);
						if (nl === -1) nl = len;
						const end =
							nl > pos && value.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
						let s = pos;
						let e = end;
						while (s < e && value.charCodeAt(s) <= 32) s++;
						while (e > s && value.charCodeAt(e - 1) <= 32) e--;
						if (s < e && value.charCodeAt(s) !== 35) {
							return value.slice(s, e);
						}
						pos = nl + 1;
					}
					return '';
				}
				return value;
			}
		}
		return '';
	}

	clearData(format?: string): void {
		this.items._deleteString(format);
	}

	setDragImage(_image: unknown, _x: number, _y: number): void {
		// No-op in headless/worker environment.
	}
}

export interface BridgeClipboardEventInit extends VirtualEventInit {
	clipboardData?: BridgeDataTransfer | unknown | null;
}

export class BridgeClipboardEvent extends VirtualEvent {
	readonly clipboardData: BridgeDataTransfer | unknown | null;

	constructor(type: string, init: BridgeClipboardEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.clipboardData = opts.clipboardData ?? null;
	}
}

export interface BridgeDragEventInit extends VirtualMouseEventInit {
	dataTransfer?: BridgeDataTransfer | unknown | null;
}

export class BridgeDragEvent extends VirtualMouseEvent {
	readonly dataTransfer: BridgeDataTransfer | unknown | null;

	constructor(type: string, init: BridgeDragEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.dataTransfer = opts.dataTransfer ?? null;
	}
}

interface BridgeCompositionEventInit extends VirtualUIEventInit {
	data?: string;
}

class BridgeCompositionEvent extends VirtualUIEvent {
	readonly data: string;

	constructor(type: string, init: BridgeCompositionEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		const data = opts.data;
		this.data = data !== undefined ? String(data) : '';
	}
}

class BridgeBeforeUnloadEvent extends VirtualEvent {
	returnValue = '';

	constructor(type = 'beforeunload', init: VirtualEventInit | null = {}) {
		super(type, init ?? {});
	}
}

interface BridgeSecurityPolicyViolationEventInit extends VirtualEventInit {
	documentURI?: string;
	referrer?: string;
	blockedURI?: string;
	effectiveDirective?: string;
	violatedDirective?: string;
	originalPolicy?: string;
	sourceFile?: string;
	sample?: string;
	disposition?: 'enforce' | 'report';
	statusCode?: number;
	lineNumber?: number;
	columnNumber?: number;
}

export class BridgeSecurityPolicyViolationEvent extends VirtualEvent {
	readonly documentURI: string;
	readonly referrer: string;
	readonly blockedURI: string;
	readonly effectiveDirective: string;
	readonly violatedDirective: string;
	readonly originalPolicy: string;
	readonly sourceFile: string;
	readonly sample: string;
	readonly disposition: 'enforce' | 'report';
	readonly statusCode: number;
	readonly lineNumber: number;
	readonly columnNumber: number;

	constructor(type: string, init: BridgeSecurityPolicyViolationEventInit = {}) {
		const opts = init ?? {};
		super(type, opts);
		const documentURI = opts.documentURI;
		const referrer = opts.referrer;
		const blockedURI = opts.blockedURI;
		const effectiveDirective = opts.effectiveDirective;
		const violatedDirective = opts.violatedDirective;
		const originalPolicy = opts.originalPolicy;
		const sourceFile = opts.sourceFile;
		const sample = opts.sample;
		const statusCode = opts.statusCode;
		const lineNumber = opts.lineNumber;
		const columnNumber = opts.columnNumber;
		const rawStatusCode = statusCode !== undefined ? Number(statusCode) : 0;
		const rawLineNumber = lineNumber !== undefined ? Number(lineNumber) : 0;
		const rawColumnNumber =
			columnNumber !== undefined ? Number(columnNumber) : 0;
		this.documentURI = documentURI !== undefined ? String(documentURI) : '';
		this.referrer = referrer !== undefined ? String(referrer) : '';
		this.blockedURI = blockedURI !== undefined ? String(blockedURI) : '';
		this.effectiveDirective =
			effectiveDirective !== undefined ? String(effectiveDirective) : '';
		this.violatedDirective =
			violatedDirective !== undefined ? String(violatedDirective) : '';
		this.originalPolicy =
			originalPolicy !== undefined ? String(originalPolicy) : '';
		this.sourceFile = sourceFile !== undefined ? String(sourceFile) : '';
		this.sample = sample !== undefined ? String(sample) : '';
		this.disposition = opts.disposition === 'report' ? 'report' : 'enforce';
		this.statusCode = Number.isFinite(rawStatusCode)
			? Math.trunc(rawStatusCode)
			: 0;
		this.lineNumber = Number.isFinite(rawLineNumber)
			? Math.trunc(rawLineNumber)
			: 0;
		this.columnNumber = Number.isFinite(rawColumnNumber)
			? Math.trunc(rawColumnNumber)
			: 0;
	}
}

const DEFAULT_USER_AGENT =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const WORKER_ONLY_GLOBALS = [
	'DedicatedWorkerGlobalScope',
	'WorkerGlobalScope',
	'SharedWorkerGlobalScope',
	'ServiceWorkerGlobalScope',
	'WorkerLocation',
	'WorkerNavigator',
	'importScripts',
] as const;

function hideWorkerGlobals(target: Record<string, unknown>): void {
	for (let i = 0; i < WORKER_ONLY_GLOBALS.length; i++) {
		const key = WORKER_ONLY_GLOBALS[i];
		try {
			Reflect.deleteProperty(target, key);
		} catch {
			// Ignore non-configurable properties.
		}
		if (
			key in target ||
			Object.getOwnPropertyDescriptor(target, key) !== undefined
		) {
			try {
				Object.defineProperty(target, key, {
					value: undefined,
					writable: true,
					configurable: true,
					enumerable: false,
				});
			} catch {
				// Ignore unforgeable properties.
			}
		}
	}
}

function isInternalCallSite(site: CallSiteLike): boolean {
	return isInternalStackFrame(String(site));
}

function wrapErrorProtoStack(
	errorProto: object,
	getPageUrl: () => string,
	customStacks: WeakMap<object, unknown>,
): void {
	const prevDesc = Object.getOwnPropertyDescriptor(errorProto, 'stack');
	if (prevDesc && !prevDesc.configurable) return;
	const origGet = prevDesc?.get;
	const origSet = prevDesc?.set;
	try {
		Object.defineProperty(errorProto, 'stack', {
			configurable: true,
			enumerable: false,
			get(this: unknown) {
				if (this && typeof this === 'object' && customStacks.has(this)) {
					return customStacks.get(this);
				}
				const raw = origGet ? origGet.call(this) : '';
				const result =
					typeof raw === 'string'
						? sanitizeGuestStackTrace(raw, getPageUrl)
						: raw;
				if (this && typeof this === 'object' && this !== errorProto) {
					customStacks.set(this, result);
				}
				return result;
			},
			set(this: unknown, value: unknown) {
				if (origSet) {
					origSet.call(this, value);
				}
				if (this && typeof this === 'object') {
					customStacks.set(this, value);
				}
			},
		});
	} catch {
		// Ignore non-configurable Error.prototype.stack.
	}
}

let cachedVmErrorScript: {
	runInContext(context: Record<string, unknown>): unknown;
} | null = null;
let cachedVmGlobalProxyScript: {
	runInContext(context: Record<string, unknown>): unknown;
} | null = null;

function getNodeVM(): {
	isContext(obj: unknown): boolean;
	Script: new (code: string) => {
		runInContext(context: Record<string, unknown>): unknown;
	};
} | null {
	try {
		const proc = (
			globalThis as {
				process?: { getBuiltinModule?: (id: string) => unknown };
			}
		).process;
		const vm =
			proc && typeof proc.getBuiltinModule === 'function'
				? (proc.getBuiltinModule('node:vm') as
						| {
								isContext(obj: unknown): boolean;
								Script: new (code: string) => {
									runInContext(context: Record<string, unknown>): unknown;
								};
						  }
						| undefined)
				: undefined;
		if (vm && typeof vm.isContext === 'function') {
			return vm;
		}
	} catch {
		// Fall back when node:vm is unavailable.
	}
	return null;
}

function resolveTargetWindowProxy(target: Record<string, unknown>): unknown {
	const vm = getNodeVM();
	if (vm && vm.isContext(target)) {
		try {
			if (!cachedVmGlobalProxyScript) {
				cachedVmGlobalProxyScript = new vm.Script('globalThis');
			}
			const proxy = cachedVmGlobalProxyScript.runInContext(target);
			if (proxy && typeof proxy === 'object') {
				return proxy;
			}
		} catch {
			// Fall back to target.
		}
	}
	return target;
}

function resolveTargetErrorCtor(
	target: Record<string, unknown>,
): ErrorConstructor | undefined {
	if (typeof target.Error === 'function') {
		return target.Error as ErrorConstructor;
	}
	const vm = getNodeVM();
	if (vm && vm.isContext(target)) {
		try {
			if (!cachedVmErrorScript) {
				cachedVmErrorScript = new vm.Script('Error');
			}
			const vmErr = cachedVmErrorScript.runInContext(target);
			if (typeof vmErr === 'function') {
				return vmErr as ErrorConstructor;
			}
		} catch {
			// Fall back to target.Error when node:vm is unavailable.
		}
	}
	return undefined;
}

function installGuestStackSanitizer(
	target: Record<string, unknown>,
	getPageUrl: () => string,
): boolean {
	const customStacks = new WeakMap<object, unknown>();
	const targetError = resolveTargetErrorCtor(target) as
		| (ErrorConstructor & {
				prepareStackTrace?: (err: Error, sites: CallSiteLike[]) => unknown;
		  })
		| undefined;

	if (targetError && targetError !== Error) {
		// Isolated realm Error (vm or iframe): safe to configure Error.prepareStackTrace
		// and Error.prototype.stack directly without affecting host Node Error.
		let userPrepare:
			((err: Error, sites: CallSiteLike[]) => unknown) | undefined;
		let inUserPrepare = false;
		const wrappedPrepare = (err: Error, sites: CallSiteLike[]): unknown => {
			if (typeof userPrepare === 'function' && !inUserPrepare) {
				inUserPrepare = true;
				try {
					const filtered: CallSiteLike[] = [];
					for (let i = 0; i < sites.length; i++) {
						if (!isInternalCallSite(sites[i])) {
							filtered.push(sites[i]);
						}
					}
					return userPrepare(err, filtered);
				} finally {
					inUserPrepare = false;
				}
			}
			return formatGuestCallSites(err, sites, getPageUrl);
		};
		try {
			Object.defineProperty(targetError, 'prepareStackTrace', {
				configurable: true,
				enumerable: false,
				get() {
					return wrappedPrepare;
				},
				set(fn: unknown) {
					userPrepare =
						typeof fn === 'function' && fn !== wrappedPrepare
							? (fn as (err: Error, sites: CallSiteLike[]) => unknown)
							: undefined;
				},
			});
		} catch {
			// Ignore if non-configurable.
		}
		if (targetError.prototype) {
			wrapErrorProtoStack(targetError.prototype, getPageUrl, customStacks);
		}
		return false;
	}

	// Shared host Error (compartment mode): NEVER mutate host globalThis.Error!
	// Wrap Error constructors on `target` and register a scoped sanitizer for
	// synchronous compartment evaluation.
	registerCompartmentStackSanitizer(target, (raw) =>
		sanitizeGuestStackTrace(raw, getPageUrl),
	);

	const wrapGuestErrorInstance = (err: object): void => {
		const origDesc = Object.getOwnPropertyDescriptor(err, 'stack');
		if (origDesc && !origDesc.configurable) return;
		const origGet = origDesc?.get;
		const origSet = origDesc?.set;
		const origVal =
			origDesc && 'value' in origDesc ? origDesc.value : undefined;
		try {
			Object.defineProperty(err, 'stack', {
				configurable: true,
				enumerable: false,
				get() {
					if (customStacks.has(err)) {
						return customStacks.get(err);
					}
					const raw = origGet
						? origGet.call(err)
						: origVal !== undefined
							? origVal
							: '';
					const result =
						typeof raw === 'string'
							? sanitizeGuestStackTrace(raw, getPageUrl)
							: raw;
					customStacks.set(err, result);
					return result;
				},
				set(value: unknown) {
					if (origSet) {
						origSet.call(err, value);
					}
					customStacks.set(err, value);
				},
			});
		} catch {
			// Ignore if instance stack cannot be wrapped.
		}
	};

	type ErrorCtorWithV8 = ErrorConstructor & {
		captureStackTrace?: (target: object, ctor?: unknown) => void;
	};
	const errorCtors: Array<[string, ErrorCtorWithV8]> = [
		['Error', Error as ErrorCtorWithV8],
		['TypeError', TypeError as ErrorCtorWithV8],
		['RangeError', RangeError as ErrorCtorWithV8],
		['ReferenceError', ReferenceError as ErrorCtorWithV8],
		['SyntaxError', SyntaxError as ErrorCtorWithV8],
		['URIError', URIError as ErrorCtorWithV8],
		['EvalError', EvalError as ErrorCtorWithV8],
	];

	let guestErrorCtor: ErrorConstructor | null = null;
	for (const [name, BaseCtor] of errorCtors) {
		const guestProto = Object.create(BaseCtor.prototype) as object;
		wrapErrorProtoStack(guestProto, getPageUrl, customStacks);

		const GuestCtor = function (this: unknown, ...args: unknown[]): Error {
			const invokedWithNew = new.target !== undefined;
			const targetCtor =
				invokedWithNew && new.target !== GuestCtor ? new.target : BaseCtor;
			const err = Reflect.construct(BaseCtor, args, targetCtor) as Error;
			try {
				const proto =
					invokedWithNew && new.target !== GuestCtor
						? (new.target as { prototype?: object }).prototype
						: guestProto;
				if (proto && typeof proto === 'object') {
					Object.setPrototypeOf(err, proto);
				}
			} catch {
				// Ignore prototype assignment errors.
			}
			if (typeof BaseCtor.captureStackTrace === 'function') {
				BaseCtor.captureStackTrace(
					err,
					invokedWithNew ? new.target : GuestCtor,
				);
			}
			wrapGuestErrorInstance(err);
			return err;
		} as unknown as ErrorConstructor;

		Object.defineProperty(GuestCtor, 'prototype', {
			value: guestProto,
			writable: false,
			enumerable: false,
			configurable: false,
		});
		Object.defineProperty(guestProto, 'constructor', {
			value: GuestCtor,
			writable: true,
			enumerable: false,
			configurable: true,
		});
		Object.defineProperty(GuestCtor, Symbol.hasInstance, {
			value(inst: unknown): boolean {
				if (this !== GuestCtor) {
					return (
						inst !== null &&
						typeof inst === 'object' &&
						Object.prototype.isPrototypeOf.call(
							(this as { prototype: object }).prototype,
							inst,
						)
					);
				}
				return (
					inst instanceof BaseCtor ||
					(inst !== null &&
						typeof inst === 'object' &&
						Object.prototype.isPrototypeOf.call(guestProto, inst))
				);
			},
			writable: false,
			enumerable: false,
			configurable: true,
		});
		if (name === 'Error') {
			guestErrorCtor = GuestCtor;
			let guestPrepare: unknown;
			Object.defineProperty(GuestCtor, 'prepareStackTrace', {
				configurable: true,
				enumerable: false,
				get() {
					return guestPrepare;
				},
				set(v: unknown) {
					guestPrepare = v;
				},
			});
			Object.defineProperty(GuestCtor, 'captureStackTrace', {
				configurable: true,
				enumerable: false,
				writable: true,
				value(obj: object, ctor?: (...args: unknown[]) => unknown) {
					if (typeof BaseCtor.captureStackTrace === 'function') {
						BaseCtor.captureStackTrace(obj, ctor ?? GuestCtor);
					}
					wrapGuestErrorInstance(obj);
				},
			});
		}
		markNative(GuestCtor, name, 1);
		defineGlobal(target, name, GuestCtor);
	}
	void guestErrorCtor;
	return true;
}

function fallbackBtoa(input: string): string {
	const str = String(input);
	const len = str.length;
	const bytes = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const code = str.charCodeAt(i);
		if (code > 0xff) {
			throw createBridgeDOMException(
				'The string to be encoded contains characters outside of the Latin1 range.',
				'InvalidCharacterError',
			);
		}
		bytes[i] = code;
	}
	return encodeBase64(bytes);
}

const BRIDGE_WS_GLOBAL_RE = /\s+/g;
const BRIDGE_WS_CHAR_RE = /\s/;
const BRIDGE_XML_PROLOG_RE = /^\s*<\?xml[\s\S]*?\?>\s*/i;
const BRIDGE_BASE64_HDR_RE = /;base64(?:$|;)/i;
const BRIDGE_NOT_PREFIX_RE = /^not\s+/i;
const BRIDGE_SELECTOR_FUNC_RE = /^selector\s*\(/i;
const BRIDGE_SVG_TAG_RE = /<svg\b/i;
const BRIDGE_SVG_W_ATTR_RE = /\bwidth\s*=\s*["']\s*(\d+(?:\.\d+)?)/i;
const BRIDGE_SVG_H_ATTR_RE = /\bheight\s*=\s*["']\s*(\d+(?:\.\d+)?)/i;

const EXTRA_SUPPORTED_CSS_PROPS = new Set([
	'accent-color',
	'anchor-name',
	'animation-composition',
	'animation-range',
	'animation-timeline',
	'appearance',
	'aspect-ratio',
	'backdrop-filter',
	'block-size',
	'border-block',
	'border-block-color',
	'border-block-end',
	'border-block-start',
	'border-block-style',
	'border-block-width',
	'border-end-end-radius',
	'border-end-start-radius',
	'border-inline',
	'border-inline-color',
	'border-inline-end',
	'border-inline-start',
	'border-inline-style',
	'border-inline-width',
	'border-start-end-radius',
	'border-start-start-radius',
	'caret-color',
	'clip-path',
	'color-scheme',
	'contain',
	'contain-intrinsic-block-size',
	'contain-intrinsic-height',
	'contain-intrinsic-inline-size',
	'contain-intrinsic-size',
	'contain-intrinsic-width',
	'container',
	'container-name',
	'container-type',
	'content-visibility',
	'cx',
	'cy',
	'd',
	'field-sizing',
	'font-optical-sizing',
	'font-palette',
	'font-variation-settings',
	'forced-color-adjust',
	'hanging-punctuation',
	'hyphenate-character',
	'hyphens',
	'image-rendering',
	'inline-size',
	'inset',
	'inset-block',
	'inset-block-end',
	'inset-block-start',
	'inset-inline',
	'inset-inline-end',
	'inset-inline-start',
	'interpolate-size',
	'isolation',
	'line-clamp',
	'margin-block',
	'margin-block-end',
	'margin-block-start',
	'margin-inline',
	'margin-inline-end',
	'margin-inline-start',
	'mask',
	'mask-clip',
	'mask-composite',
	'mask-image',
	'mask-mode',
	'mask-origin',
	'mask-position',
	'mask-repeat',
	'mask-size',
	'max-block-size',
	'max-inline-size',
	'min-block-size',
	'min-inline-size',
	'mix-blend-mode',
	'object-fit',
	'object-position',
	'offset',
	'offset-anchor',
	'offset-distance',
	'offset-path',
	'offset-position',
	'offset-rotate',
	'overflow-anchor',
	'overflow-block',
	'overflow-clip-margin',
	'overflow-inline',
	'overflow-wrap',
	'overscroll-behavior',
	'overscroll-behavior-block',
	'overscroll-behavior-inline',
	'overscroll-behavior-x',
	'overscroll-behavior-y',
	'padding-block',
	'padding-block-end',
	'padding-block-start',
	'padding-inline',
	'padding-inline-end',
	'padding-inline-start',
	'paint-order',
	'position-anchor',
	'position-area',
	'position-try',
	'position-try-fallbacks',
	'position-visibility',
	'print-color-adjust',
	'r',
	'rx',
	'ry',
	'scroll-margin-block',
	'scroll-margin-bottom',
	'scroll-margin-inline',
	'scroll-margin-left',
	'scroll-margin-right',
	'scroll-margin-top',
	'scroll-padding-block',
	'scroll-padding-bottom',
	'scroll-padding-inline',
	'scroll-padding-left',
	'scroll-padding-right',
	'scroll-padding-top',
	'scroll-snap-stop',
	'scroll-timeline',
	'scroll-timeline-axis',
	'scroll-timeline-name',
	'scrollbar-color',
	'scrollbar-gutter',
	'scrollbar-width',
	'shape-image-threshold',
	'shape-margin',
	'shape-outside',
	'text-box',
	'text-box-edge',
	'text-box-trim',
	'text-decoration-color',
	'text-decoration-line',
	'text-decoration-skip-ink',
	'text-decoration-style',
	'text-decoration-thickness',
	'text-emphasis',
	'text-emphasis-color',
	'text-emphasis-position',
	'text-emphasis-style',
	'text-rendering',
	'text-underline-offset',
	'text-underline-position',
	'text-wrap',
	'text-wrap-mode',
	'text-wrap-style',
	'timeline-scope',
	'view-timeline',
	'view-timeline-axis',
	'view-timeline-inset',
	'view-timeline-name',
	'view-transition-class',
	'view-transition-name',
	'word-wrap',
	'x',
	'y',
]);

function checkEnumCssValue(prop: string, val: string): boolean | null {
	switch (prop) {
		case 'position':
			return (
				val === 'static' ||
				val === 'relative' ||
				val === 'absolute' ||
				val === 'fixed' ||
				val === 'sticky'
			);
		case 'container-type':
			return val === 'normal' || val === 'size' || val === 'inline-size';
		case 'visibility':
			return val === 'visible' || val === 'hidden' || val === 'collapse';
		case 'box-sizing':
			return val === 'content-box' || val === 'border-box';
		case 'flex-direction':
			return (
				val === 'row' ||
				val === 'row-reverse' ||
				val === 'column' ||
				val === 'column-reverse'
			);
		case 'text-wrap':
			return (
				val === 'wrap' ||
				val === 'nowrap' ||
				val === 'balance' ||
				val === 'pretty' ||
				val === 'stable'
			);
		default:
			return null;
	}
}
const isCssWideKeyword = (val: string): boolean =>
	val === 'initial' ||
	val === 'inherit' ||
	val === 'unset' ||
	val === 'revert' ||
	val === 'revert-layer';
const IMPORTANT_CSS_SUFFIX_RE = /\s*!important\s*$/;

function isBridgeAsciiDigits(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

function startsWithJavascriptScheme(s: string): boolean {
	return (
		s.length >= 11 &&
		s.charCodeAt(10) === 58 &&
		(s.charCodeAt(0) | 32) === 106 &&
		(s.charCodeAt(1) | 32) === 97 &&
		(s.charCodeAt(2) | 32) === 118 &&
		(s.charCodeAt(3) | 32) === 97 &&
		(s.charCodeAt(4) | 32) === 115 &&
		(s.charCodeAt(5) | 32) === 99 &&
		(s.charCodeAt(6) | 32) === 114 &&
		(s.charCodeAt(7) | 32) === 105 &&
		(s.charCodeAt(8) | 32) === 112 &&
		(s.charCodeAt(9) | 32) === 116
	);
}

function isValidCustomElementName(s: string): boolean {
	const len = s.length;
	if (len < 2) return false;
	const c0 = s.charCodeAt(0);
	if (c0 < 97 || c0 > 122) return false;
	let hasDash = false;
	for (let i = 1; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c === 45) {
			hasDash = true;
		} else if (!(
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 46 ||
			c === 95
		)) {
			return false;
		}
	}
	return hasDash;
}

function isBridgeWsAt(str: string, idx: number): boolean {
	const c = str.charCodeAt(idx);
	return (
		c === 32 ||
		(c >= 9 && c <= 13) ||
		(c > 127 && BRIDGE_WS_CHAR_RE.test(str[idx]))
	);
}

function hasWindowFeatureToken(lower: string, tokenName: string): boolean {
	const tlen = tokenName.length;
	const len = lower.length;
	let i = 0;
	while (i < len) {
		while (i < len && (lower.charCodeAt(i) === 44 || isBridgeWsAt(lower, i))) {
			i++;
		}
		if (i >= len) break;
		const start = i;
		while (i < len && lower.charCodeAt(i) !== 44 && !isBridgeWsAt(lower, i)) {
			i++;
		}
		const tokLen = i - start;
		if (tokLen === tlen && lower.startsWith(tokenName, start)) return true;
		if (
			tokLen > tlen &&
			lower.charCodeAt(start + tlen) === 61 &&
			lower.startsWith(tokenName, start)
		) {
			const val = lower.slice(start + tlen + 1, i);
			if (val !== '0' && val !== 'no' && val !== 'false') return true;
		}
	}
	return false;
}

function hasBridgeRelToken(lower: string, token: string): boolean {
	const tlen = token.length;
	let at = lower.indexOf(token);
	while (at !== -1) {
		const b = at === 0 ? 32 : lower.charCodeAt(at - 1);
		const beforeOk =
			b === 32 ||
			(b >= 9 && b <= 13) ||
			(b > 127 && BRIDGE_WS_CHAR_RE.test(lower[at - 1]));
		const end = at + tlen;
		const a = end === lower.length ? 32 : lower.charCodeAt(end);
		const afterOk =
			a === 32 ||
			(a >= 9 && a <= 13) ||
			(a > 127 && BRIDGE_WS_CHAR_RE.test(lower[end]));
		if (beforeOk && afterOk) return true;
		at = lower.indexOf(token, at + 1);
	}
	return false;
}

const ATOB_BODY_RE = /^[A-Za-z0-9+/]*$/;

function fallbackAtob(input: string): string {
	const raw = String(input);
	let cleaned = raw;
	const rLen = raw.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < rLen; i++) {
		const c = raw.charCodeAt(i);
		if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) {
			out += raw.slice(last, i);
			last = i + 1;
		}
	}
	if (last !== 0) cleaned = out + raw.slice(last);
	if (cleaned.length % 4 === 1) {
		throw createBridgeDOMException(
			'The string to be decoded is not correctly encoded.',
			'InvalidCharacterError',
		);
	}
	let padEnd = cleaned.length;
	while (padEnd > 0 && cleaned.charCodeAt(padEnd - 1) === 61) padEnd--;
	const body = padEnd === cleaned.length ? cleaned : cleaned.slice(0, padEnd);
	if (!ATOB_BODY_RE.test(body)) {
		throw createBridgeDOMException(
			'The string to be decoded is not correctly encoded.',
			'InvalidCharacterError',
		);
	}
	if (body.length === 0) return '';
	const bytes = decodeBase64(body);
	const len = bytes.length;
	if (len <= 8192) {
		return String.fromCharCode.apply(null, bytes as unknown as number[]);
	}
	const chunks: string[] = [];
	for (let i = 0; i < len; i += 8192) {
		chunks.push(
			String.fromCharCode.apply(
				null,
				bytes.subarray(i, Math.min(i + 8192, len)) as unknown as number[],
			),
		);
	}
	return chunks.join('');
}

function createBridgeDOMException(message: string, name: string): Error {
	if (typeof DOMException === 'function') {
		return new DOMException(message, name);
	}
	const err = new Error(message);
	err.name = name;
	return err;
}

const PLAIN_CLONE_FALLBACK = Symbol('plain-clone-fallback');

function clonePlain(
	value: unknown,
	depth: number,
	seen: Set<object> | null,
): unknown {
	if (depth > 16) return PLAIN_CLONE_FALLBACK;
	if (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		return value;
	}
	if (typeof value !== 'object') return PLAIN_CLONE_FALLBACK;
	let visited = seen;
	if (visited !== null) {
		if (visited.has(value)) return PLAIN_CLONE_FALLBACK;
		visited.add(value);
	}
	if (Array.isArray(value)) {
		const len = value.length;
		const out = new Array(len);
		for (let i = 0; i < len; i++) {
			const desc = Object.getOwnPropertyDescriptor(value, i);
			if (!desc || desc.get || desc.set) return PLAIN_CLONE_FALLBACK;
			const elem = desc.value;
			if (elem !== null && typeof elem === 'object' && visited === null) {
				visited = new Set<object>();
				visited.add(value);
			}
			const c = clonePlain(elem, depth + 1, visited);
			if (c === PLAIN_CLONE_FALLBACK) return PLAIN_CLONE_FALLBACK;
			out[i] = c;
		}
		return out;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype) {
		return PLAIN_CLONE_FALLBACK;
	}
	const rec = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const k in rec) {
		if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
		const desc = Object.getOwnPropertyDescriptor(rec, k);
		if (!desc || desc.get || desc.set) return PLAIN_CLONE_FALLBACK;
		const prop = desc.value;
		if (prop !== null && typeof prop === 'object' && visited === null) {
			visited = new Set<object>();
			visited.add(value);
		}
		const c = clonePlain(prop, depth + 1, visited);
		if (c === PLAIN_CLONE_FALLBACK) return PLAIN_CLONE_FALLBACK;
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

function safeClone<T>(
	value: T,
	seen?: WeakMap<object, unknown>,
	isRoot = true,
): T {
	if (value === null || value === undefined || typeof value !== 'object') {
		return value;
	}
	if (seen && seen.has(value as object)) {
		return seen.get(value as object) as T;
	}
	if (isRoot) {
		const fast = clonePlain(value, 0, null);
		if (fast !== PLAIN_CLONE_FALLBACK) return fast as T;
	}
	if (isRoot && typeof structuredClone === 'function') {
		try {
			return structuredClone(value);
		} catch {
			// Fall back to plain recursive clone for non-transferable host objects.
		}
	}
	if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
	const map = seen ?? new WeakMap<object, unknown>();
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		map.set(value as object, out);
		for (let i = 0; i < value.length; i++) {
			try {
				out[i] = safeClone(value[i], map, false);
			} catch {
				out[i] = undefined;
			}
		}
		return out as unknown as T;
	}
	const out: Record<string, unknown> = {};
	map.set(value as object, out);
	const rec = value as Record<string, unknown>;
	try {
		for (const key in rec) {
			if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
			try {
				const cloned = safeClone(rec[key], map, false);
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
			} catch {
				// Skip properties whose getter throws or cannot be cloned.
			}
		}
	} catch {
		return out as T;
	}
	return out as T;
}

function defineGlobal(
	target: Record<string, unknown>,
	key: string,
	value: unknown,
): void {
	try {
		Object.defineProperty(target, key, {
			value,
			writable: true,
			configurable: true,
			enumerable: true,
		});
	} catch {
		try {
			target[key] = value;
		} catch {
			// Skip unforgeable properties (e.g. iframe Window.location/document).
		}
	}
}

function defineAccessor(
	target: Record<string, unknown>,
	key: string,
	get: () => unknown,
	set?: (value: unknown) => void,
): void {
	const markedGet = markNative(get, `get ${key}`, 0);
	const markedSet = set ? markNative(set, `set ${key}`, 1) : undefined;
	try {
		Object.defineProperty(target, key, {
			get: markedGet,
			set: markedSet,
			configurable: true,
			enumerable: true,
		});
	} catch {
		// Skip unforgeable properties.
	}
}

const MAX_CAMEL_KEBAB_CACHE = 512;
const camelToKebabCache = new Map<string, string>();

function camelToKebab(name: string): string {
	if (
		name.length >= 2 &&
		name.charCodeAt(0) === 45 &&
		name.charCodeAt(1) === 45
	) {
		return name;
	}
	const cached = camelToKebabCache.get(name);
	if (cached !== undefined) return cached;
	let out: string;
	if (name === 'cssFloat') {
		out = 'float';
	} else {
		const len = name.length;
		let hasUpper = false;
		for (let i = 0; i < len; i++) {
			const c = name.charCodeAt(i);
			if (c >= 65 && c <= 90) {
				hasUpper = true;
				break;
			}
		}
		if (!hasUpper) {
			out = name.startsWith('webkit-') ? `-${name}` : name;
		} else {
			let res = '';
			let last = 0;
			for (let i = 0; i < len; i++) {
				const c = name.charCodeAt(i);
				if (c >= 65 && c <= 90) {
					if (i > last) res += name.slice(last, i);
					res += `-${String.fromCharCode(c + 32)}`;
					last = i + 1;
				}
			}
			if (last < len) res += name.slice(last);
			out = res.startsWith('webkit-') ? `-${res}` : res;
		}
	}
	if (camelToKebabCache.size < MAX_CAMEL_KEBAB_CACHE) {
		camelToKebabCache.set(name, out);
	}
	return out;
}

function firstSrcsetCandidate(raw: string): string {
	const len = raw.length;
	let start = 0;
	while (start < len && raw.charCodeAt(start) <= 32) start++;
	if (start >= len) return '';
	let end = start;
	while (end < len) {
		const c = raw.charCodeAt(end);
		if (c <= 32) break;
		end++;
	}
	while (end > start && raw.charCodeAt(end - 1) === 44 /* , */) end--;
	return end > start ? raw.slice(start, end) : '';
}

function parseUrlSafe(raw: string, base?: string): URL {
	if (!base && !raw.includes(':')) return new URL('about:blank');
	try {
		return base ? new URL(raw, base) : new URL(raw);
	} catch {
		return new URL('about:blank');
	}
}

function createComputedStyleProxy(computed: ComputedStyleResult): unknown {
	let obj: Record<string, string> | null = null;
	let keys: string[] | null = null;
	const ensure = (): { obj: Record<string, string>; keys: string[] } => {
		if (obj === null || keys === null) {
			obj = computed.toObject();
			keys = Object.keys(obj);
		}
		return { obj, keys };
	};
	const base: Record<string, unknown> = {
		get length() {
			return ensure().keys.length;
		},
		get cssText() {
			const { obj: o, keys: k } = ensure();
			const len = k.length;
			if (len === 0) return '';
			let out = `${k[0]}: ${o[k[0]]};`;
			for (let i = 1; i < len; i++) {
				const key = k[i];
				out += ` ${key}: ${o[key]};`;
			}
			return out;
		},
		getPropertyValue(property: string): string {
			return computed.getPropertyValue(String(property));
		},
		getPropertyPriority(_property: string): string {
			return '';
		},
		item(index: number): string {
			return ensure().keys[index] ?? '';
		},
		setProperty(): void {
			throw createBridgeDOMException(
				'Computed styles are read-only.',
				'NoModificationAllowedError',
			);
		},
		removeProperty(): string {
			throw createBridgeDOMException(
				'Computed styles are read-only.',
				'NoModificationAllowedError',
			);
		},
		[Symbol.iterator](): IterableIterator<string> {
			return ensure().keys[Symbol.iterator]();
		},
	};
	Object.setPrototypeOf(base, VirtualStyleDeclaration.prototype);
	markNativeObject(base, 'CSSStyleDeclaration');

	return new Proxy(base, {
		ownKeys(t) {
			ensure();
			return Reflect.ownKeys(t);
		},
		has(t, prop) {
			if (prop in t) return true;
			if (typeof prop === 'string') {
				const first = prop.charCodeAt(0);
				if (first >= 48 && first <= 57) {
					const idx = Number(prop);
					if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
						return idx < ensure().keys.length;
					}
				}
				return isKnownCssStyleProperty(prop);
			}
			return false;
		},
		get(t, prop, receiver) {
			if (prop in t) {
				return Reflect.get(t, prop, receiver);
			}
			if (typeof prop === 'string') {
				const first = prop.charCodeAt(0);
				if (first >= 48 && first <= 57) {
					const idx = Number(prop);
					if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
						const k = ensure().keys;
						if (idx < k.length) {
							return k[idx];
						}
					}
				}
				return computed.getPropertyValue(camelToKebab(prop));
			}
			return undefined;
		},
	});
}

function makeEmptyRect(): VirtualDOMRect {
	return {
		x: 0,
		y: 0,
		width: 0,
		height: 0,
		top: 0,
		right: 0,
		bottom: 0,
		left: 0,
	};
}

function makeViewportRect(width: number, height: number): VirtualDOMRect {
	return {
		x: 0,
		y: 0,
		width,
		height,
		top: 0,
		right: width,
		bottom: height,
		left: 0,
	};
}

function intersectRects(a: VirtualDOMRect, b: VirtualDOMRect): VirtualDOMRect {
	const left = Math.max(a.left, b.left);
	const top = Math.max(a.top, b.top);
	const right = Math.min(a.right, b.right);
	const bottom = Math.min(a.bottom, b.bottom);
	const width = Math.max(0, right - left);
	const height = Math.max(0, bottom - top);
	if (width === 0 || height === 0) return makeEmptyRect();
	return { x: left, y: top, width, height, top, right, bottom, left };
}

function createMessageEvent(
	type: string,
	data: unknown,
	origin: string,
	source: unknown = null,
	ports: readonly unknown[] = [],
): VirtualMessageEvent {
	return markVirtualEventTrusted(
		new VirtualMessageEvent(type, {
			bubbles: false,
			cancelable: false,
			data,
			origin,
			source,
			lastEventId: '',
			ports: Array.isArray(ports) ? Object.freeze(ports.slice()) : [],
		}),
	);
}

const BRIDGE_COOKIE_DATE_CACHE_MAX = 128;
const BRIDGE_COOKIE_DATE_CACHE = new Map<string, number>();

function isBridgeCookieWs(c: number): boolean {
	return (
		c === 32 ||
		(c >= 9 && c <= 13) ||
		c === 160 ||
		c === 0xfeff ||
		(c >= 0x2000 && c <= 0x200a) ||
		c === 0x1680 ||
		c === 0x2028 ||
		c === 0x2029 ||
		c === 0x202f ||
		c === 0x205f ||
		c === 0x3000
	);
}

function parseBridgeCookieDateCached(raw: string): number {
	if (raw.length === 0 || raw.length > 64 || !raw.endsWith('GMT')) {
		return Date.parse(raw);
	}
	const hit = BRIDGE_COOKIE_DATE_CACHE.get(raw);
	if (hit !== undefined) return hit;
	const parsed = Date.parse(raw);
	if (BRIDGE_COOKIE_DATE_CACHE.size >= BRIDGE_COOKIE_DATE_CACHE_MAX) {
		const oldest = BRIDGE_COOKIE_DATE_CACHE.keys().next().value;
		if (oldest !== undefined) BRIDGE_COOKIE_DATE_CACHE.delete(oldest);
	}
	BRIDGE_COOKIE_DATE_CACHE.set(raw, parsed);
	return parsed;
}

function sliceTrimmedAttrVal(attr: string, attrEq: number): string {
	if (attrEq < 0) return '';
	let s = attrEq + 1;
	let e = attr.length;
	while (s < e && isBridgeCookieWs(attr.charCodeAt(s))) s++;
	while (e > s && isBridgeCookieWs(attr.charCodeAt(e - 1))) e--;
	return s >= e ? '' : attr.slice(s, e);
}

function parseCookieAssignment(
	cookieMap: Map<string, string>,
	raw: string,
): void {
	const str = String(raw);
	const firstSemi = str.indexOf(';');
	const pair = (firstSemi === -1 ? str : str.slice(0, firstSemi)).trim();
	if (!pair) return;
	const eq = pair.indexOf('=');
	if (eq <= 0) return;
	const name = pair.slice(0, eq).trim();
	const value = pair.slice(eq + 1).trim();
	if (!name) return;

	let expired = false;
	if (firstSemi !== -1) {
		let now = -1;
		const len = str.length;
		let start = firstSemi + 1;
		while (start < len) {
			const semi = str.indexOf(';', start);
			const end = semi === -1 ? len : semi;
			const attr = str.slice(start, end).trim();
			if (attr) {
				const attrEq = attr.indexOf('=');
				let s = 0;
				let e = attrEq >= 0 ? attrEq : attr.length;
				let nonAscii = false;
				while (s < e) {
					const c = attr.charCodeAt(s);
					if (c === 32 || (c >= 9 && c <= 13)) s++;
					else {
						if (c >= 128) nonAscii = true;
						break;
					}
				}
				while (e > s) {
					const c = attr.charCodeAt(e - 1);
					if (c === 32 || (c >= 9 && c <= 13)) e--;
					else {
						if (c >= 128) nonAscii = true;
						break;
					}
				}
				let kind = 0;
				if (nonAscii) {
					const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr)
						.trim()
						.toLowerCase();
					if (attrName === 'max-age') kind = 1;
					else if (attrName === 'expires') kind = 2;
				} else if (e - s === 7) {
					const c0 = attr.charCodeAt(s) | 32;
					if (
						c0 === 109 &&
						(attr.charCodeAt(s + 1) | 32) === 97 &&
						(attr.charCodeAt(s + 2) | 32) === 120 &&
						attr.charCodeAt(s + 3) === 45 &&
						(attr.charCodeAt(s + 4) | 32) === 97 &&
						(attr.charCodeAt(s + 5) | 32) === 103 &&
						(attr.charCodeAt(s + 6) | 32) === 101
					) {
						kind = 1;
					} else if (
						c0 === 101 &&
						(attr.charCodeAt(s + 1) | 32) === 120 &&
						(attr.charCodeAt(s + 2) | 32) === 112 &&
						(attr.charCodeAt(s + 3) | 32) === 105 &&
						(attr.charCodeAt(s + 4) | 32) === 114 &&
						(attr.charCodeAt(s + 5) | 32) === 101 &&
						(attr.charCodeAt(s + 6) | 32) === 115
					) {
						kind = 2;
					}
				}
				if (kind === 1) {
					const attrVal = sliceTrimmedAttrVal(attr, attrEq);
					const secs = Number(attrVal);
					if (Number.isFinite(secs) && secs <= 0) expired = true;
				} else if (kind === 2) {
					const attrVal = sliceTrimmedAttrVal(attr, attrEq);
					const ts = parseBridgeCookieDateCached(attrVal);
					if (Number.isFinite(ts)) {
						if (now < 0) now = Date.now();
						if (ts <= now) expired = true;
					}
				}
			}
			if (semi === -1) break;
			start = semi + 1;
		}
	}

	if (expired) {
		cookieMap.delete(name);
	} else {
		cookieMap.set(name, value);
	}
}

function serializeCookieMap(cookieMap: Map<string, string>): string {
	if (cookieMap.size === 0) return '';
	let out = '';
	for (const [k, v] of cookieMap) {
		out = out ? `${out}; ${k}=${v}` : `${k}=${v}`;
	}
	return out;
}

const UUID_HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	UUID_HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

function createFallbackCrypto(): {
	getRandomValues<T extends ArrayBufferView>(typedArray: T): T;
	randomUUID(): string;
	subtle: SubtleCrypto | undefined;
} {
	const hostCrypto =
		typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined;

	const getRandomValues = <T extends ArrayBufferView>(typedArray: T): T => {
		if (!ArrayBuffer.isView(typedArray)) {
			throw new TypeError(
				'crypto.getRandomValues requires an ArrayBufferView argument',
			);
		}
		if (hostCrypto && typeof hostCrypto.getRandomValues === 'function') {
			return hostCrypto.getRandomValues(typedArray);
		}
		const bytes = new Uint8Array(
			typedArray.buffer,
			typedArray.byteOffset,
			typedArray.byteLength,
		);
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = Math.floor(Math.random() * 256);
		}
		return typedArray;
	};

	const randomUUID = (): string => {
		if (hostCrypto && typeof hostCrypto.randomUUID === 'function') {
			return hostCrypto.randomUUID();
		}
		const bytes = getRandomValues(new Uint8Array(16));
		bytes[6] = (bytes[6] & 0x0f) | 0x40;
		bytes[8] = (bytes[8] & 0x3f) | 0x80;
		return `${UUID_HEX_LUT[bytes[0]]}${UUID_HEX_LUT[bytes[1]]}${UUID_HEX_LUT[bytes[2]]}${UUID_HEX_LUT[bytes[3]]}-${UUID_HEX_LUT[bytes[4]]}${UUID_HEX_LUT[bytes[5]]}-${UUID_HEX_LUT[bytes[6]]}${UUID_HEX_LUT[bytes[7]]}-${UUID_HEX_LUT[bytes[8]]}${UUID_HEX_LUT[bytes[9]]}-${UUID_HEX_LUT[bytes[10]]}${UUID_HEX_LUT[bytes[11]]}${UUID_HEX_LUT[bytes[12]]}${UUID_HEX_LUT[bytes[13]]}${UUID_HEX_LUT[bytes[14]]}${UUID_HEX_LUT[bytes[15]]}`;
	};

	return {
		getRandomValues,
		randomUUID,
		subtle: hostCrypto?.subtle,
	};
}

function populateFormDataFromVirtualForm(
	fd: FormData,
	form: VirtualElement,
	submitter?: unknown,
): void {
	const subEl = submitter instanceof VirtualElement ? submitter : null;
	const entries = collectFormEntries(form, subEl);
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		fd.append(entry[0], entry[1]);
	}
}

function createBridgeFormDataCtor(): typeof FormData | null {
	const NativeFormData =
		typeof globalThis.FormData === 'function' ? globalThis.FormData : null;
	if (!NativeFormData) return null;

	class BridgeFormData extends NativeFormData {
		constructor(form?: unknown, submitter?: unknown) {
			if (form instanceof VirtualElement) {
				super();
				if (form.localName !== 'form') {
					throw new TypeError(
						"Failed to construct 'FormData': parameter 1 is not of type 'HTMLFormElement'.",
					);
				}
				populateFormDataFromVirtualForm(this, form, submitter);
			} else if (form === undefined) {
				super();
			} else {
				super(form as HTMLFormElement);
			}
		}
	}

	return BridgeFormData as unknown as typeof FormData;
}

const TRUSTED_TYPE_TOKEN = Symbol('stomp.trustedTypeToken');

class BridgeTrustedHTML {
	private readonly _value: string;

	constructor(token: symbol, value = '') {
		if (token !== TRUSTED_TYPE_TOKEN) {
			throw new TypeError('Illegal constructor');
		}
		this._value = String(value);
	}

	toString(): string {
		return this._value;
	}

	toJSON(): string {
		return this._value;
	}

	get [Symbol.toStringTag](): string {
		return 'TrustedHTML';
	}
}

class BridgeTrustedScript {
	private readonly _value: string;

	constructor(token: symbol, value = '') {
		if (token !== TRUSTED_TYPE_TOKEN) {
			throw new TypeError('Illegal constructor');
		}
		this._value = String(value);
	}

	toString(): string {
		return this._value;
	}

	toJSON(): string {
		return this._value;
	}

	get [Symbol.toStringTag](): string {
		return 'TrustedScript';
	}
}

class BridgeTrustedScriptURL {
	private readonly _value: string;

	constructor(token: symbol, value = '') {
		if (token !== TRUSTED_TYPE_TOKEN) {
			throw new TypeError('Illegal constructor');
		}
		this._value = String(value);
	}

	toString(): string {
		return this._value;
	}

	toJSON(): string {
		return this._value;
	}

	get [Symbol.toStringTag](): string {
		return 'TrustedScriptURL';
	}
}

interface TrustedTypePolicyOptionsLike {
	createHTML?: (input: string, ...args: unknown[]) => string;
	createScript?: (input: string, ...args: unknown[]) => string;
	createScriptURL?: (input: string, ...args: unknown[]) => string;
}

class BridgeTrustedTypePolicy {
	readonly name: string;
	private readonly _options: TrustedTypePolicyOptionsLike;

	constructor(
		token: symbol,
		name: string,
		options: TrustedTypePolicyOptionsLike = {},
	) {
		if (token !== TRUSTED_TYPE_TOKEN) {
			throw new TypeError('Illegal constructor');
		}
		this.name = String(name);
		this._options = options ?? {};
	}

	createHTML(input: string, ...args: unknown[]): BridgeTrustedHTML {
		if (typeof this._options.createHTML !== 'function') {
			throw new TypeError(
				`Policy '${this.name}' does not define 'createHTML'.`,
			);
		}
		const val = this._options.createHTML(String(input), ...args);
		return new BridgeTrustedHTML(TRUSTED_TYPE_TOKEN, String(val));
	}

	createScript(input: string, ...args: unknown[]): BridgeTrustedScript {
		if (typeof this._options.createScript !== 'function') {
			throw new TypeError(
				`Policy '${this.name}' does not define 'createScript'.`,
			);
		}
		const val = this._options.createScript(String(input), ...args);
		return new BridgeTrustedScript(TRUSTED_TYPE_TOKEN, String(val));
	}

	createScriptURL(input: string, ...args: unknown[]): BridgeTrustedScriptURL {
		if (typeof this._options.createScriptURL !== 'function') {
			throw new TypeError(
				`Policy '${this.name}' does not define 'createScriptURL'.`,
			);
		}
		const val = this._options.createScriptURL(String(input), ...args);
		return new BridgeTrustedScriptURL(TRUSTED_TYPE_TOKEN, String(val));
	}
}

class BridgeTrustedTypePolicyFactory {
	readonly emptyHTML: BridgeTrustedHTML = new BridgeTrustedHTML(
		TRUSTED_TYPE_TOKEN,
		'',
	);
	readonly emptyScript: BridgeTrustedScript = new BridgeTrustedScript(
		TRUSTED_TYPE_TOKEN,
		'',
	);
	private _defaultPolicy: BridgeTrustedTypePolicy | null = null;

	get defaultPolicy(): BridgeTrustedTypePolicy | null {
		return this._defaultPolicy;
	}

	createPolicy(
		policyName: string,
		policyOptions: TrustedTypePolicyOptionsLike = {},
	): BridgeTrustedTypePolicy {
		const name = String(policyName);
		if (name === 'default' && this._defaultPolicy !== null) {
			throw new TypeError("Policy with name 'default' already exists.");
		}
		const policy = new BridgeTrustedTypePolicy(
			TRUSTED_TYPE_TOKEN,
			name,
			policyOptions ?? {},
		);
		if (name === 'default') {
			this._defaultPolicy = policy;
		}
		return policy;
	}

	isHTML(value: unknown): value is BridgeTrustedHTML {
		return value instanceof BridgeTrustedHTML;
	}

	isScript(value: unknown): value is BridgeTrustedScript {
		return value instanceof BridgeTrustedScript;
	}

	isScriptURL(value: unknown): value is BridgeTrustedScriptURL {
		return value instanceof BridgeTrustedScriptURL;
	}

	getAttributeType(
		tagName: string,
		attribute: string,
		_elementNS?: string | null,
		_attrNS?: string | null,
	): string | null {
		const rawAttr = String(attribute);
		const aLen = rawAttr.length;
		if (aLen >= 2) {
			if (
				(rawAttr.charCodeAt(0) | 32) === 111 &&
				(rawAttr.charCodeAt(1) | 32) === 110
			) {
				return 'TrustedScript';
			}
			if (aLen !== 3 && aLen !== 4 && aLen !== 6 && aLen !== 8) {
				return null;
			}
			let attr: string;
			if (
				rawAttr === 'src' ||
				rawAttr === 'srcdoc' ||
				rawAttr === 'data' ||
				rawAttr === 'codebase'
			) {
				attr = rawAttr;
			} else {
				const c0 = rawAttr.charCodeAt(0) | 32;
				if (c0 !== 115 && c0 !== 100 && c0 !== 99) return null;
				attr = rawAttr.toLowerCase();
				if (
					attr !== 'src' &&
					attr !== 'srcdoc' &&
					attr !== 'data' &&
					attr !== 'codebase'
				) {
					return null;
				}
			}
			const tag = String(tagName).toLowerCase();
			if (tag === 'script' && attr === 'src') return 'TrustedScriptURL';
			if (tag === 'iframe' && attr === 'srcdoc') return 'TrustedHTML';
			if (tag === 'embed' && attr === 'src') return 'TrustedScriptURL';
			if (tag === 'object' && (attr === 'data' || attr === 'codebase')) {
				return 'TrustedScriptURL';
			}
		}
		return null;
	}

	getPropertyType(
		tagName: string,
		property: string,
		_elementNS?: string | null,
	): string | null {
		const prop = String(property);
		if (prop.charCodeAt(0) === 111 && prop.charCodeAt(1) === 110) {
			return 'TrustedScript';
		}
		switch (prop) {
			case 'innerHTML':
			case 'outerHTML':
				return 'TrustedHTML';
			case 'srcdoc':
				return String(tagName).toLowerCase() === 'iframe'
					? 'TrustedHTML'
					: null;
			case 'src': {
				const tag = String(tagName).toLowerCase();
				return tag === 'script' || tag === 'embed' ? 'TrustedScriptURL' : null;
			}
			case 'text':
			case 'textContent':
			case 'innerText':
				return String(tagName).toLowerCase() === 'script'
					? 'TrustedScript'
					: null;
			case 'data':
			case 'codeBase':
				return String(tagName).toLowerCase() === 'object'
					? 'TrustedScriptURL'
					: null;
			default:
				return null;
		}
	}
}

class BridgeStyleSheet {
	disabled = false;
	readonly href: string | null = null;
	readonly media: VirtualMediaList = new VirtualMediaList();
	readonly ownerNode: VirtualElement | null = null;
	readonly parentStyleSheet: BridgeStyleSheet | null = null;
	readonly title: string | null = null;
	readonly type: string = 'text/css';

	static [Symbol.hasInstance](instance: unknown): boolean {
		if (this === BridgeStyleSheet) {
			return (
				instance instanceof VirtualCSSStyleSheet ||
				(instance !== null &&
					typeof instance === 'object' &&
					'cssRules' in instance &&
					'ownerNode' in instance) ||
				Function.prototype[Symbol.hasInstance].call(this, instance)
			);
		}
		return Function.prototype[Symbol.hasInstance].call(this, instance);
	}
}

function parseStyleSheetListIndex(prop: string | symbol): number {
	if (typeof prop !== 'string') return -1;
	const len = prop.length;
	if (len === 0) return -1;
	const first = prop.charCodeAt(0);
	if (first === 48) return len === 1 ? 0 : -1;
	if (first < 49 || first > 57) return -1;
	for (let i = 1; i < len; i++) {
		const code = prop.charCodeAt(i);
		if (code < 48 || code > 57) return -1;
	}
	const n = Number(prop);
	return Number.isSafeInteger(n) ? n : -1;
}

class BridgeStyleSheetList {
	private readonly _getSheets: () => readonly (
		BridgeStyleSheet | VirtualStyleSheet
	)[];
	[index: number]: BridgeStyleSheet | VirtualStyleSheet;

	constructor(
		source:
			| (BridgeStyleSheet | VirtualStyleSheet)[]
			| (() => readonly (BridgeStyleSheet | VirtualStyleSheet)[]) = [],
	) {
		this._getSheets =
			typeof source === 'function' ? source : () => source.slice();

		return new Proxy(this, {
			get(target, prop, receiver) {
				const idx = parseStyleSheetListIndex(prop);
				if (idx >= 0) {
					const list = target._getSheets();
					return idx < list.length ? list[idx] : undefined;
				}
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				const idx = parseStyleSheetListIndex(prop);
				if (idx >= 0) {
					return idx < target._getSheets().length;
				}
				return Reflect.has(target, prop);
			},
			ownKeys(target) {
				const len = target._getSheets().length;
				const keys: (string | symbol)[] = [];
				for (let i = 0; i < len; i++) keys.push(String(i));
				return keys;
			},
			getOwnPropertyDescriptor(target, prop) {
				const idx = parseStyleSheetListIndex(prop);
				if (idx >= 0) {
					const list = target._getSheets();
					if (idx < list.length) {
						return {
							value: list[idx],
							writable: false,
							enumerable: true,
							configurable: true,
						};
					}
				}
				return Reflect.getOwnPropertyDescriptor(target, prop);
			},
		});
	}

	get length(): number {
		return this._getSheets().length;
	}

	item(index: number): BridgeStyleSheet | VirtualStyleSheet | null {
		const idx = Math.trunc(Number(index));
		const list = this._getSheets();
		return idx >= 0 && idx < list.length ? list[idx] : null;
	}

	*[Symbol.iterator](): IterableIterator<BridgeStyleSheet | VirtualStyleSheet> {
		for (const s of this._getSheets()) {
			yield s;
		}
	}
}

class BridgeCSSKeyframeRule extends VirtualCSSRule {
	readonly type = VirtualCSSRule.KEYFRAME_RULE;
	keyText: string;
	readonly style: VirtualCSSStyleDeclaration;

	constructor(keyText = '0%', styleText = '') {
		super();
		this.keyText = String(keyText);
		this.style = new VirtualCSSStyleDeclaration(this, styleText);
	}

	get cssText(): string {
		const body = this.style.cssText;
		return body ? `${this.keyText} { ${body} }` : `${this.keyText} {}`;
	}
}

class BridgeCSSKeyframesRule extends VirtualCSSRule {
	readonly type = VirtualCSSRule.KEYFRAMES_RULE;
	name: string;
	readonly cssRules: BridgeCSSKeyframeRule[] =
		attachCollectionItemMethods<BridgeCSSKeyframeRule>([]);

	constructor(name = '') {
		super();
		this.name = String(name);
	}

	get cssText(): string {
		const list = this.cssRules;
		let rules = '';
		for (let i = 0; i < list.length; i++) {
			if (i > 0) rules += ' ';
			rules += list[i].cssText;
		}
		return rules
			? `@keyframes ${this.name} { ${rules} }`
			: `@keyframes ${this.name} {}`;
	}

	appendRule(rule: string): void {
		const s = String(rule).trim();
		const len = s.length;
		if (len < 3 || s.charCodeAt(len - 1) !== 125) return;
		const open = s.indexOf('{');
		if (open <= 0) return;
		const key = s.slice(0, open).trim();
		if (!key) return;
		const kf = new BridgeCSSKeyframeRule(
			key,
			s.slice(open + 1, len - 1).trim(),
		);
		kf.parentRule = this;
		kf.parentStyleSheet = this.parentStyleSheet;
		this.cssRules.push(kf);
	}

	deleteRule(select: string): void {
		const target = String(select).trim();
		for (let i = this.cssRules.length - 1; i >= 0; i--) {
			if (this.cssRules[i].keyText === target) {
				this.cssRules.splice(i, 1);
				return;
			}
		}
	}

	findRule(select: string): BridgeCSSKeyframeRule | null {
		const target = String(select).trim();
		for (let i = this.cssRules.length - 1; i >= 0; i--) {
			if (this.cssRules[i].keyText === target) {
				return this.cssRules[i];
			}
		}
		return null;
	}
}

class BridgePerformanceEntry {
	readonly name: string;
	readonly entryType: string;
	readonly startTime: number;
	readonly duration: number;

	constructor(name = '', entryType = '', startTime = 0, duration = 0) {
		this.name = String(name);
		this.entryType = String(entryType);
		this.startTime = Number(startTime);
		this.duration = Number(duration);
	}

	toJSON(): Record<string, unknown> {
		return {
			name: this.name,
			entryType: this.entryType,
			startTime: this.startTime,
			duration: this.duration,
		};
	}
}

class BridgePerformanceMark extends BridgePerformanceEntry {
	readonly detail: unknown;

	constructor(
		name: string,
		markOptions?: { startTime?: number; detail?: unknown },
	) {
		const start =
			markOptions && typeof markOptions.startTime === 'number'
				? markOptions.startTime
				: 0;
		super(name, 'mark', start, 0);
		this.detail = markOptions?.detail ?? null;
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			detail: this.detail,
		};
	}
}

class BridgePerformanceMeasure extends BridgePerformanceEntry {
	readonly detail: unknown;

	constructor(
		name: string,
		startTime = 0,
		duration = 0,
		detail: unknown = null,
	) {
		super(name, 'measure', startTime, duration);
		this.detail = detail;
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			detail: this.detail,
		};
	}
}

class BridgePerformanceResourceTiming extends BridgePerformanceEntry {
	readonly initiatorType: string = 'other';
	readonly nextHopProtocol: string = 'h2';
	readonly workerStart: number = 0;
	readonly redirectStart: number = 0;
	readonly redirectEnd: number = 0;
	readonly fetchStart: number = 0;
	readonly domainLookupStart: number = 0;
	readonly domainLookupEnd: number = 0;
	readonly connectStart: number = 0;
	readonly connectEnd: number = 0;
	readonly secureConnectionStart: number = 0;
	readonly requestStart: number = 0;
	readonly responseStart: number = 0;
	readonly responseEnd: number = 0;
	readonly transferSize: number = 0;
	readonly encodedBodySize: number = 0;
	readonly decodedBodySize: number = 0;

	constructor(
		name = '',
		entryType = 'resource',
		startTime = 0,
		duration = 0,
		initiatorType = 'other',
	) {
		super(name, entryType, startTime, duration);
		this.initiatorType = initiatorType;
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			initiatorType: this.initiatorType,
			nextHopProtocol: this.nextHopProtocol,
			workerStart: this.workerStart,
			redirectStart: this.redirectStart,
			redirectEnd: this.redirectEnd,
			fetchStart: this.fetchStart,
			domainLookupStart: this.domainLookupStart,
			domainLookupEnd: this.domainLookupEnd,
			connectStart: this.connectStart,
			connectEnd: this.connectEnd,
			secureConnectionStart: this.secureConnectionStart,
			requestStart: this.requestStart,
			responseStart: this.responseStart,
			responseEnd: this.responseEnd,
			transferSize: this.transferSize,
			encodedBodySize: this.encodedBodySize,
			decodedBodySize: this.decodedBodySize,
		};
	}
}

class BridgePerformanceNavigationTiming extends BridgePerformanceResourceTiming {
	readonly type: 'navigate' | 'reload' | 'back_forward' | 'prerender' =
		'navigate';
	readonly redirectCount: number = 0;
	readonly unloadEventStart: number = 0;
	readonly unloadEventEnd: number = 0;
	readonly domInteractive: number = 0;
	readonly domContentLoadedEventStart: number = 0;
	readonly domContentLoadedEventEnd: number = 0;
	readonly domComplete: number = 0;
	readonly loadEventStart: number = 0;
	readonly loadEventEnd: number = 0;

	constructor(name = '') {
		super(name, 'navigation', 0, 0, 'navigation');
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			type: this.type,
			redirectCount: this.redirectCount,
			unloadEventStart: this.unloadEventStart,
			unloadEventEnd: this.unloadEventEnd,
			domInteractive: this.domInteractive,
			domContentLoadedEventStart: this.domContentLoadedEventStart,
			domContentLoadedEventEnd: this.domContentLoadedEventEnd,
			domComplete: this.domComplete,
			loadEventStart: this.loadEventStart,
			loadEventEnd: this.loadEventEnd,
		};
	}
}

class BridgeScreenOrientation extends VirtualEventTarget {
	private readonly _getType: () => string;
	readonly angle: number = 0;
	onchange: ((ev: VirtualEvent) => void) | null = null;

	constructor(getType: () => string = () => 'landscape-primary') {
		super();
		this._getType = getType;
	}

	get type(): string {
		return this._getType();
	}

	async lock(_orientation: string): Promise<void> {}

	unlock(): void {}
}

class BridgeStorage {
	private readonly _map = new Map<string, string>();

	constructor() {
		if (typeof Proxy !== 'function') return;
		return new Proxy(this, {
			get(target, prop) {
				if (typeof prop === 'symbol' || prop in target) {
					const val = Reflect.get(target, prop);
					return typeof val === 'function' ? val.bind(target) : val;
				}
				const item = target.getItem(String(prop));
				return item === null ? undefined : item;
			},
			set(target, prop, value, receiver) {
				if (typeof prop === 'symbol' || prop in target) {
					return Reflect.set(target, prop, value, receiver);
				}
				target.setItem(String(prop), String(value));
				return true;
			},
			has(target, prop) {
				if (typeof prop === 'symbol' || prop in target) return prop in target;
				return target.getItem(String(prop)) !== null;
			},
			deleteProperty(target, prop) {
				if (typeof prop === 'symbol' || prop in target) return true;
				target.removeItem(String(prop));
				return true;
			},
			ownKeys(target) {
				const out = new Array<string>(target._map.size);
				let i = 0;
				for (const k of target._map.keys()) out[i++] = k;
				return out;
			},
			getOwnPropertyDescriptor(target, prop) {
				if (typeof prop === 'symbol' || prop in target) {
					return Reflect.getOwnPropertyDescriptor(target, prop);
				}
				const item = target.getItem(String(prop));
				if (item === null) return undefined;
				return {
					value: item,
					writable: true,
					enumerable: true,
					configurable: true,
				};
			},
		});
	}

	get length(): number {
		return this._map.size;
	}

	key(index: number): string | null {
		const idx = Math.trunc(Number(index));
		if (idx < 0 || idx >= this._map.size) return null;
		let i = 0;
		for (const k of this._map.keys()) {
			if (i === idx) return k;
			i++;
		}
		return null;
	}

	getItem(key: string): string | null {
		const k = String(key);
		return this._map.has(k) ? this._map.get(k)! : null;
	}

	setItem(key: string, value: string): void {
		this._map.set(String(key), String(value));
	}

	removeItem(key: string): void {
		this._map.delete(String(key));
	}

	clear(): void {
		this._map.clear();
	}
}

class BridgeBarProp {
	readonly visible: boolean;

	constructor(visible = true) {
		this.visible = Boolean(visible);
	}
}

class BridgeExternal {
	AddSearchProvider(): void {}
	IsSearchProviderInstalled(): number {
		return 0;
	}
}

const CHROME_PDF_PLUGINS = [
	{
		name: 'PDF Viewer',
		filename: 'internal-pdf-viewer',
		description: 'Portable Document Format',
	},
	{
		name: 'Chrome PDF Viewer',
		filename: 'internal-pdf-viewer',
		description: 'Portable Document Format',
	},
	{
		name: 'Chromium PDF Viewer',
		filename: 'internal-pdf-viewer',
		description: 'Portable Document Format',
	},
	{
		name: 'Microsoft Edge PDF Viewer',
		filename: 'internal-pdf-viewer',
		description: 'Portable Document Format',
	},
	{
		name: 'WebKit built-in PDF',
		filename: 'internal-pdf-viewer',
		description: 'Portable Document Format',
	},
] as const;

const CHROME_PDF_MIMES = [
	{
		type: 'application/pdf',
		suffixes: 'pdf',
		description: 'Portable Document Format',
	},
	{
		type: 'text/pdf',
		suffixes: 'pdf',
		description: 'Portable Document Format',
	},
] as const;

class BridgeMimeType {
	readonly type: string;
	readonly suffixes: string;
	readonly description: string;
	readonly enabledPlugin: BridgePlugin;

	constructor(
		type: string,
		suffixes: string,
		description: string,
		enabledPlugin: BridgePlugin,
	) {
		this.type = type;
		this.suffixes = suffixes;
		this.description = description;
		this.enabledPlugin = enabledPlugin;
	}
}

class BridgePlugin {
	readonly name: string;
	readonly filename: string;
	readonly description: string;
	readonly length: number;
	private readonly _mimes: BridgeMimeType[] = [];

	[index: number]: BridgeMimeType;
	[name: string]: unknown;

	constructor(name: string, filename: string, description: string) {
		this.name = name;
		this.filename = filename;
		this.description = description;
		this.length = CHROME_PDF_MIMES.length;
		for (let i = 0; i < CHROME_PDF_MIMES.length; i++) {
			const spec = CHROME_PDF_MIMES[i];
			const mime = new BridgeMimeType(
				spec.type,
				spec.suffixes,
				spec.description,
				this,
			);
			markNativeObject(mime, 'MimeType');
			this._mimes.push(mime);
			this[i] = mime;
			this[spec.type] = mime;
		}
	}

	item(index: number): BridgeMimeType | null {
		const idx = Number(index) >>> 0;
		return idx < this._mimes.length ? this._mimes[idx] : null;
	}

	namedItem(name: string): BridgeMimeType | null {
		const key = String(name);
		const mimes = this._mimes;
		for (let i = 0, len = mimes.length; i < len; i++) {
			const m = mimes[i];
			if (m.type === key) return m;
		}
		return null;
	}

	*[Symbol.iterator](): IterableIterator<BridgeMimeType> {
		for (let i = 0; i < this._mimes.length; i++) {
			yield this._mimes[i];
		}
	}
}

class BridgeMimeTypeArray {
	readonly length: number;
	private readonly _items: BridgeMimeType[];

	[index: number]: BridgeMimeType;
	[name: string]: unknown;

	constructor(items: readonly BridgeMimeType[] = []) {
		this._items = items.slice();
		this.length = this._items.length;
		for (let i = 0; i < this._items.length; i++) {
			const item = this._items[i];
			this[i] = item;
			this[item.type] = item;
		}
	}

	item(index: number): BridgeMimeType | null {
		const idx = Number(index) >>> 0;
		return idx < this._items.length ? this._items[idx] : null;
	}

	namedItem(name: string): BridgeMimeType | null {
		const key = String(name);
		const items = this._items;
		for (let i = 0, len = items.length; i < len; i++) {
			const m = items[i];
			if (m.type === key) return m;
		}
		return null;
	}

	*[Symbol.iterator](): IterableIterator<BridgeMimeType> {
		for (let i = 0; i < this._items.length; i++) {
			yield this._items[i];
		}
	}
}

class BridgePluginArray {
	readonly length: number;
	private readonly _items: BridgePlugin[];

	[index: number]: BridgePlugin;
	[name: string]: unknown;

	constructor(items: readonly BridgePlugin[] = []) {
		this._items = items.slice();
		this.length = this._items.length;
		for (let i = 0; i < this._items.length; i++) {
			const item = this._items[i];
			this[i] = item;
			this[item.name] = item;
		}
	}

	item(index: number): BridgePlugin | null {
		const idx = Number(index) >>> 0;
		return idx < this._items.length ? this._items[idx] : null;
	}

	namedItem(name: string): BridgePlugin | null {
		const key = String(name);
		const items = this._items;
		for (let i = 0, len = items.length; i < len; i++) {
			const p = items[i];
			if (p.name === key) return p;
		}
		return null;
	}

	refresh(_reload?: boolean): void {}

	*[Symbol.iterator](): IterableIterator<BridgePlugin> {
		for (let i = 0; i < this._items.length; i++) {
			yield this._items[i];
		}
	}
}

function buildChromePdfPlugins(): {
	plugins: BridgePluginArray;
	mimeTypes: BridgeMimeTypeArray;
} {
	const pluginList = CHROME_PDF_PLUGINS.map((spec) => {
		const plugin = new BridgePlugin(spec.name, spec.filename, spec.description);
		markNativeObject(plugin, 'Plugin');
		return plugin;
	});
	const primaryPlugin = pluginList[0];
	const mimeList: BridgeMimeType[] = [];
	for (let i = 0; i < primaryPlugin.length; i++) {
		const m = primaryPlugin.item(i);
		if (m) mimeList.push(m);
	}
	const plugins = new BridgePluginArray(pluginList);
	const mimeTypes = new BridgeMimeTypeArray(mimeList);
	markNativeObject(plugins, 'PluginArray');
	markNativeObject(mimeTypes, 'MimeTypeArray');
	return { plugins, mimeTypes };
}

class BridgeGPU {
	readonly wgslLanguageFeatures = new Set<string>();

	async requestAdapter(_options?: unknown): Promise<null> {
		return null;
	}

	getPreferredCanvasFormat(): string {
		return 'bgra8unorm';
	}
}

function splitTopLevelUnion(expr: string): string[] {
	if (expr.indexOf('|') === -1) {
		const trimmed = expr.trim();
		return trimmed ? [trimmed] : [];
	}
	const out: string[] = [];
	let depth = 0;
	let quote: string | null = null;
	let start = 0;
	for (let i = 0; i < expr.length; i++) {
		const ch = expr[i];
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (ch === '[' || ch === '(') {
			depth++;
		} else if (ch === ']' || ch === ')') {
			if (depth > 0) depth--;
		} else if (ch === '|' && depth === 0) {
			const part = expr.slice(start, i).trim();
			if (part) out.push(part);
			start = i + 1;
		}
	}
	const tail = expr.slice(start).trim();
	if (tail) out.push(tail);
	return out;
}

function splitXPathSteps(
	path: string,
): Array<{ descendant: boolean; step: string }> {
	const steps: Array<{ descendant: boolean; step: string }> = [];
	let i = 0;
	if (path.startsWith('//')) {
		i = 2;
	} else if (path.startsWith('/')) {
		i = 1;
	}
	let descendant = path.startsWith('//');
	let depth = 0;
	let quote: string | null = null;
	let segStart = i;
	while (i <= path.length) {
		const ch = i < path.length ? path[i] : '/';
		if (quote) {
			if (ch === quote) quote = null;
			i++;
			continue;
		}
		if (i < path.length && (ch === "'" || ch === '"')) {
			quote = ch;
			i++;
			continue;
		}
		if (i < path.length && (ch === '[' || ch === '(')) {
			depth++;
			i++;
			continue;
		}
		if (i < path.length && (ch === ']' || ch === ')')) {
			if (depth > 0) depth--;
			i++;
			continue;
		}
		if ((ch === '/' || i === path.length) && depth === 0) {
			const seg = path.slice(segStart, i).trim();
			if (seg) {
				steps.push({ descendant, step: seg });
				descendant = false;
			}
			if (i + 1 < path.length && path[i + 1] === '/') {
				descendant = true;
				i += 2;
			} else {
				i += 1;
			}
			segStart = i;
			continue;
		}
		i++;
	}
	return steps;
}

function parseXPathStep(rawStep: string): {
	axisTest: string;
	predicates: string[];
} {
	const predicates: string[] = [];
	let firstBracket = -1;
	let quote: string | null = null;
	let depth = 0;
	let predStart = -1;
	for (let i = 0; i < rawStep.length; i++) {
		const ch = rawStep[i];
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === '[') {
			if (depth === 0) {
				if (firstBracket === -1) firstBracket = i;
				predStart = i + 1;
			}
			depth++;
		} else if (ch === ']') {
			depth--;
			if (depth === 0 && predStart !== -1) {
				predicates.push(rawStep.slice(predStart, i).trim());
				predStart = -1;
			}
		}
	}
	const axisTest =
		firstBracket === -1
			? rawStep.trim()
			: rawStep.slice(0, firstBracket).trim();
	return { axisTest, predicates };
}

function matchXPathNodeTest(node: VirtualNode, test: string): boolean {
	if (test === 'node()') return true;
	if (test === 'text()') return node instanceof VirtualText;
	if (test === 'comment()') return node instanceof VirtualComment;
	if (!(node instanceof VirtualElement)) return false;
	if (test === '*') return true;
	const colonIdx = test.indexOf(':');
	const local = colonIdx >= 0 ? test.slice(colonIdx + 1) : test;
	return (
		node.localName.length === local.length &&
		(node.localName === local || node.localName === local.toLowerCase())
	);
}

function unquoteXPathLiteral(raw: string): string {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith("'") && trimmed.endsWith("'")) ||
		(trimmed.startsWith('"') && trimmed.endsWith('"'))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function isBadSelectorInner(inner: string): boolean {
	const c0 = inner.charCodeAt(0);
	if (c0 >= 48 && c0 <= 57) return true;
	for (let i = 0; i < inner.length; i++) {
		const c = inner.charCodeAt(i);
		if (c === 123 || c === 125 || c === 59) return true;
	}
	return false;
}

function hasNoLineTerminator(s: string, start: number, end: number): boolean {
	for (let i = start; i < end; i++) {
		const c = s.charCodeAt(i);
		if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) return false;
	}
	return true;
}

const XPATH_CONTAINS_RE = /^contains\(\s*([^,]+?)\s*,\s*(['"][^'"]*['"])\s*\)$/;
const XPATH_EQ_RE = /^(@?[A-Za-z0-9_.:-]+|\.|text\(\))\s*=\s*(.+)$/;

function matchXPathPredicate(
	node: VirtualNode,
	pred: string,
	indexInMatch: number,
	totalMatches: number,
): boolean {
	const trimmed = pred.trim();
	if (!trimmed) return true;
	if (isBridgeAsciiDigits(trimmed)) {
		return indexInMatch + 1 === Number(trimmed);
	}
	if (trimmed === 'last()') {
		return indexInMatch === totalMatches - 1;
	}
	if (trimmed.startsWith('not(') && trimmed.endsWith(')')) {
		return !matchXPathPredicate(
			node,
			trimmed.slice(4, -1),
			indexInMatch,
			totalMatches,
		);
	}
	const containsMatch =
		trimmed.startsWith('contains(') && trimmed.endsWith(')')
			? XPATH_CONTAINS_RE.exec(trimmed)
			: null;
	if (containsMatch) {
		const lhs = containsMatch[1].trim();
		const needle = unquoteXPathLiteral(containsMatch[2]);
		if (lhs.startsWith('@')) {
			if (!(node instanceof VirtualElement)) return false;
			const val = node.getAttribute(lhs.slice(1));
			return val !== null && val.includes(needle);
		}
		if (lhs === '.' || lhs === 'text()') {
			return (node.textContent ?? '').includes(needle);
		}
	}
	const eqMatch =
		trimmed.indexOf('=') !== -1 ? XPATH_EQ_RE.exec(trimmed) : null;
	if (eqMatch) {
		const lhs = eqMatch[1].trim();
		const rhs = unquoteXPathLiteral(eqMatch[2]);
		if (lhs.startsWith('@')) {
			if (!(node instanceof VirtualElement)) return false;
			return node.getAttribute(lhs.slice(1)) === rhs;
		}
		if (lhs === '.' || lhs === 'text()') {
			return (node.textContent ?? '') === rhs;
		}
	}
	if (trimmed.startsWith('@')) {
		return (
			node instanceof VirtualElement && node.hasAttribute(trimmed.slice(1))
		);
	}
	return true;
}

function collectDescendantOrSelf(
	root: VirtualNode,
	includeRoot: boolean,
): VirtualNode[] {
	const out: VirtualNode[] = [];
	const visit = (n: VirtualNode, include: boolean): void => {
		if (include) out.push(n);
		for (let i = 0; i < n.childNodes.length; i++) {
			visit(n.childNodes[i], true);
		}
	};
	visit(root, includeRoot);
	return out;
}

function evaluateSingleXPathNodes(
	expr: string,
	contextNode: VirtualNode,
	rootDoc: VirtualDocument,
): VirtualNode[] {
	const trimmed = expr.trim();
	if (!trimmed) return [];
	if (trimmed === '.') return [contextNode];
	if (trimmed === '..') {
		return contextNode.parentNode ? [contextNode.parentNode] : [];
	}

	const isRooted = trimmed.startsWith('/');
	let currentNodes: VirtualNode[] = [isRooted ? rootDoc : contextNode];
	const steps = splitXPathSteps(trimmed);

	for (let s = 0; s < steps.length; s++) {
		const { descendant, step } = steps[s];
		if (step === '.') continue;
		if (step === '..') {
			const parents: VirtualNode[] = [];
			for (const n of currentNodes) {
				if (n.parentNode && !parents.includes(n.parentNode)) {
					parents.push(n.parentNode);
				}
			}
			currentNodes = parents;
			continue;
		}

		const { axisTest, predicates } = parseXPathStep(step);
		let candidates: VirtualNode[] = [];
		const seen = new Set<VirtualNode>();

		for (const base of currentNodes) {
			const pool = descendant
				? collectDescendantOrSelf(base, false)
				: base.childNodes;
			for (let i = 0; i < pool.length; i++) {
				const candidate = pool[i];
				if (seen.has(candidate)) continue;
				if (matchXPathNodeTest(candidate, axisTest)) {
					seen.add(candidate);
					candidates.push(candidate);
				}
			}
		}

		for (let p = 0; p < predicates.length; p++) {
			const total = candidates.length;
			if (total === 0) break;
			const pred = predicates[p];
			let write = 0;
			for (let idx = 0; idx < total; idx++) {
				const node = candidates[idx];
				if (matchXPathPredicate(node, pred, idx, total)) {
					candidates[write++] = node;
				}
			}
			candidates.length = write;
		}
		currentNodes = candidates;
		if (currentNodes.length === 0) break;
	}

	return currentNodes;
}

function evaluateXPathExpression(
	expression: string,
	contextNode: VirtualNode,
	rootDoc: VirtualDocument,
	requestedType: number,
): VirtualXPathResult {
	const raw = String(expression).trim();
	const rawLen = raw.length;
	const endsWithParen = rawLen > 0 && raw.charCodeAt(rawLen - 1) === 41;
	if (
		endsWithParen &&
		rawLen > 7 &&
		raw.startsWith('count(') &&
		hasNoLineTerminator(raw, 6, rawLen - 1)
	) {
		const nodes = evaluateSingleXPathNodes(
			raw.slice(6, rawLen - 1),
			contextNode,
			rootDoc,
		);
		const type =
			requestedType === VirtualXPathResult.ANY_TYPE
				? VirtualXPathResult.NUMBER_TYPE
				: requestedType;
		return new VirtualXPathResult(type, {
			numberValue: nodes.length,
			stringValue: String(nodes.length),
			booleanValue: nodes.length > 0,
			nodes,
		});
	}

	if (
		endsWithParen &&
		rawLen > 9 &&
		raw.startsWith('boolean(') &&
		hasNoLineTerminator(raw, 8, rawLen - 1)
	) {
		const nodes = evaluateSingleXPathNodes(
			raw.slice(8, rawLen - 1),
			contextNode,
			rootDoc,
		);
		const boolVal = nodes.length > 0;
		const type =
			requestedType === VirtualXPathResult.ANY_TYPE
				? VirtualXPathResult.BOOLEAN_TYPE
				: requestedType;
		return new VirtualXPathResult(type, {
			booleanValue: boolVal,
			numberValue: boolVal ? 1 : 0,
			stringValue: String(boolVal),
			nodes,
		});
	}

	let strExpr: string | null = null;
	let isNormalizeSpace = false;
	if (endsWithParen) {
		if (
			rawLen > 8 &&
			raw.startsWith('string(') &&
			hasNoLineTerminator(raw, 7, rawLen - 1)
		) {
			strExpr = raw.slice(7, rawLen - 1);
		} else if (
			rawLen > 17 &&
			raw.startsWith('normalize-space(') &&
			hasNoLineTerminator(raw, 16, rawLen - 1)
		) {
			strExpr = raw.slice(16, rawLen - 1);
			isNormalizeSpace = true;
		}
	}
	if (strExpr !== null) {
		const nodes = evaluateSingleXPathNodes(strExpr, contextNode, rootDoc);
		const rawText = nodes[0]?.textContent ?? '';
		let strVal = rawText;
		if (isNormalizeSpace) {
			const trimmed = rawText.trim();
			const tLen = trimmed.length;
			let out = '';
			let last = 0;
			let fallback = false;
			for (let i = 0; i < tLen; i++) {
				const c = trimmed.charCodeAt(i);
				if (c > 127) {
					fallback = true;
					break;
				}
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 12 ||
					c === 11
				) {
					let j = i + 1;
					while (j < tLen) {
						const nc = trimmed.charCodeAt(j);
						if (
							nc === 32 ||
							nc === 9 ||
							nc === 10 ||
							nc === 13 ||
							nc === 12 ||
							nc === 11
						) {
							j++;
						} else if (nc > 127) {
							fallback = true;
							break;
						} else {
							break;
						}
					}
					if (fallback) break;
					if (c !== 32 || j > i + 1) {
						out += trimmed.slice(last, i) + ' ';
						last = j;
					}
					i = j - 1;
				}
			}
			strVal = fallback
				? trimmed.replace(BRIDGE_WS_GLOBAL_RE, ' ')
				: last === 0
					? trimmed
					: out + trimmed.slice(last);
		}
		const type =
			requestedType === VirtualXPathResult.ANY_TYPE
				? VirtualXPathResult.STRING_TYPE
				: requestedType;
		return new VirtualXPathResult(type, {
			stringValue: strVal,
			booleanValue: strVal.length > 0,
			numberValue: Number(strVal),
			nodes,
		});
	}

	const branches = splitTopLevelUnion(raw);
	const merged: VirtualNode[] = [];
	const seen = new Set<VirtualNode>();
	for (let i = 0; i < branches.length; i++) {
		const list = evaluateSingleXPathNodes(branches[i], contextNode, rootDoc);
		for (let j = 0; j < list.length; j++) {
			if (!seen.has(list[j])) {
				seen.add(list[j]);
				merged.push(list[j]);
			}
		}
	}

	const resolvedType =
		requestedType === VirtualXPathResult.ANY_TYPE
			? VirtualXPathResult.UNORDERED_NODE_ITERATOR_TYPE
			: requestedType;

	return new VirtualXPathResult(resolvedType, {
		nodes: merged,
		numberValue: Number(merged[0]?.textContent ?? Number.NaN),
		stringValue: merged[0]?.textContent ?? '',
		booleanValue: merged.length > 0,
	});
}

class BridgeGamepad {
	readonly id: string = '';
	readonly index: number = 0;
	readonly connected: boolean = false;
	readonly timestamp: number = 0;
	readonly mapping: string = 'standard';
	readonly axes: readonly number[] = [];
	readonly buttons: readonly unknown[] = [];
}

class BridgeSpeechSynthesis extends VirtualEventTarget {
	readonly paused: boolean = false;
	readonly pending: boolean = false;
	readonly speaking: boolean = false;
	onvoiceschanged: ((ev: VirtualEvent) => void) | null = null;

	cancel(): void {}
	getVoices(): unknown[] {
		return [];
	}
	pause(): void {}
	resume(): void {}
	speak(_utterance: unknown): void {}
}

class BridgeSpeechSynthesisUtterance extends VirtualEventTarget {
	lang = '';
	pitch = 1;
	rate = 1;
	text = '';
	voice: unknown = null;
	volume = 1;
	onboundary: ((ev: VirtualEvent) => void) | null = null;
	onend: ((ev: VirtualEvent) => void) | null = null;
	onerror: ((ev: VirtualEvent) => void) | null = null;
	onmark: ((ev: VirtualEvent) => void) | null = null;
	onpause: ((ev: VirtualEvent) => void) | null = null;
	onresume: ((ev: VirtualEvent) => void) | null = null;
	onstart: ((ev: VirtualEvent) => void) | null = null;

	constructor(text = '') {
		super();
		this.text = String(text);
	}
}

class BridgeCustomElementRegistry {
	define(
		_name: string,
		_ctor: CustomElementConstructorLike,
		_options?: { extends?: string },
	): void {}
	get(_name: string): CustomElementConstructorLike | undefined {
		return undefined;
	}
	whenDefined(_name: string): Promise<CustomElementConstructorLike> {
		return new Promise(() => {});
	}
	upgrade(_root: VirtualNode): void {}
}

const elementInternalsByElement = new WeakMap<
	VirtualElement,
	BridgeElementInternals
>();

class BridgeElementInternals {
	private readonly _host: VirtualElement;
	readonly states = new Set<string>();
	private _validationMessage = '';
	private _ariaValues = new Map<string, string | null>();
	private _validity: Record<string, boolean> = {
		valueMissing: false,
		typeMismatch: false,
		patternMismatch: false,
		tooLong: false,
		tooShort: false,
		rangeUnderflow: false,
		rangeOverflow: false,
		stepMismatch: false,
		badInput: false,
		customError: false,
		valid: true,
	};

	constructor(host: VirtualElement) {
		this._host = host;
	}

	get shadowRoot(): VirtualShadowRoot | null {
		return this._host._vdomShadowRoot;
	}

	get form(): VirtualElement | null {
		return this._host.form;
	}

	get validity(): Record<string, boolean> {
		return { ...this._validity };
	}

	get validationMessage(): string {
		return this._validationMessage;
	}

	get willValidate(): boolean {
		return false;
	}

	get labels(): VirtualNodeList {
		return new VirtualNodeList([]);
	}

	setFormValue(_value: unknown, _state?: unknown): void {}

	setValidity(
		flags: Record<string, boolean> = {},
		message = '',
		_anchor?: VirtualElement,
	): void {
		const cur = this._validity;
		const valueMissing = flags.valueMissing ?? cur.valueMissing;
		const typeMismatch = flags.typeMismatch ?? cur.typeMismatch;
		const patternMismatch = flags.patternMismatch ?? cur.patternMismatch;
		const tooLong = flags.tooLong ?? cur.tooLong;
		const tooShort = flags.tooShort ?? cur.tooShort;
		const rangeUnderflow = flags.rangeUnderflow ?? cur.rangeUnderflow;
		const rangeOverflow = flags.rangeOverflow ?? cur.rangeOverflow;
		const stepMismatch = flags.stepMismatch ?? cur.stepMismatch;
		const badInput = flags.badInput ?? cur.badInput;
		const customError = flags.customError ?? cur.customError;
		const valid =
			!valueMissing &&
			!typeMismatch &&
			!patternMismatch &&
			!tooLong &&
			!tooShort &&
			!rangeUnderflow &&
			!rangeOverflow &&
			!stepMismatch &&
			!badInput &&
			!customError;
		this._validity = {
			valueMissing,
			typeMismatch,
			patternMismatch,
			tooLong,
			tooShort,
			rangeUnderflow,
			rangeOverflow,
			stepMismatch,
			badInput,
			customError,
			valid,
		};
		this._validationMessage = valid ? '' : String(message);
	}

	checkValidity(): boolean {
		return Boolean(this._validity.valid);
	}

	reportValidity(): boolean {
		return Boolean(this._validity.valid);
	}

	private _getAriaProp(name: string): string | null {
		return this._ariaValues.get(name) ?? null;
	}

	private _setAriaProp(name: string, value: string | null | undefined): void {
		if (value === null || value === undefined) {
			this._ariaValues.set(name, null);
		} else {
			this._ariaValues.set(name, String(value));
		}
	}

	get role(): string | null {
		return this._getAriaProp('role');
	}
	set role(value: string | null | undefined) {
		this._setAriaProp('role', value);
	}
	get ariaLabel(): string | null {
		return this._getAriaProp('ariaLabel');
	}
	set ariaLabel(value: string | null | undefined) {
		this._setAriaProp('ariaLabel', value);
	}
	get ariaExpanded(): string | null {
		return this._getAriaProp('ariaExpanded');
	}
	set ariaExpanded(value: string | null | undefined) {
		this._setAriaProp('ariaExpanded', value);
	}
	get ariaHidden(): string | null {
		return this._getAriaProp('ariaHidden');
	}
	set ariaHidden(value: string | null | undefined) {
		this._setAriaProp('ariaHidden', value);
	}
	get ariaDisabled(): string | null {
		return this._getAriaProp('ariaDisabled');
	}
	set ariaDisabled(value: string | null | undefined) {
		this._setAriaProp('ariaDisabled', value);
	}
	get ariaChecked(): string | null {
		return this._getAriaProp('ariaChecked');
	}
	set ariaChecked(value: string | null | undefined) {
		this._setAriaProp('ariaChecked', value);
	}
	get ariaSelected(): string | null {
		return this._getAriaProp('ariaSelected');
	}
	set ariaSelected(value: string | null | undefined) {
		this._setAriaProp('ariaSelected', value);
	}
	get ariaPressed(): string | null {
		return this._getAriaProp('ariaPressed');
	}
	set ariaPressed(value: string | null | undefined) {
		this._setAriaProp('ariaPressed', value);
	}
	get ariaCurrent(): string | null {
		return this._getAriaProp('ariaCurrent');
	}
	set ariaCurrent(value: string | null | undefined) {
		this._setAriaProp('ariaCurrent', value);
	}
	get ariaHasPopup(): string | null {
		return this._getAriaProp('ariaHasPopup');
	}
	set ariaHasPopup(value: string | null | undefined) {
		this._setAriaProp('ariaHasPopup', value);
	}
	get ariaControls(): string | null {
		return this._getAriaProp('ariaControls');
	}
	set ariaControls(value: string | null | undefined) {
		this._setAriaProp('ariaControls', value);
	}
	get ariaDescribedBy(): string | null {
		return this._getAriaProp('ariaDescribedBy');
	}
	set ariaDescribedBy(value: string | null | undefined) {
		this._setAriaProp('ariaDescribedBy', value);
	}
	get ariaLabelledBy(): string | null {
		return this._getAriaProp('ariaLabelledBy');
	}
	set ariaLabelledBy(value: string | null | undefined) {
		this._setAriaProp('ariaLabelledBy', value);
	}
	get ariaLive(): string | null {
		return this._getAriaProp('ariaLive');
	}
	set ariaLive(value: string | null | undefined) {
		this._setAriaProp('ariaLive', value);
	}
	get ariaModal(): string | null {
		return this._getAriaProp('ariaModal');
	}
	set ariaModal(value: string | null | undefined) {
		this._setAriaProp('ariaModal', value);
	}
	get ariaOrientation(): string | null {
		return this._getAriaProp('ariaOrientation');
	}
	set ariaOrientation(value: string | null | undefined) {
		this._setAriaProp('ariaOrientation', value);
	}
	get ariaRoleDescription(): string | null {
		return this._getAriaProp('ariaRoleDescription');
	}
	set ariaRoleDescription(value: string | null | undefined) {
		this._setAriaProp('ariaRoleDescription', value);
	}
}

let nextBridgeWsId = 1;
let activeDomBridgeCount = 0;
const VDOM_PROTO_BASELINES = new Map<
	object,
	Map<string | symbol, PropertyDescriptor>
>();

function getSharedVdomPrototypes(): object[] {
	const protos: object[] = [
		VirtualEventTarget.prototype,
		VirtualNode.prototype,
		VirtualText.prototype,
		VirtualComment.prototype,
		VirtualDocumentFragment.prototype,
		VirtualShadowRoot.prototype,
		VirtualElement.prototype,
		VirtualDocument.prototype,
		VirtualAttr.prototype,
		VirtualNamedNodeMap.prototype,
		VirtualNodeList.prototype,
		VirtualRadioNodeList.prototype,
		VirtualHTMLCollection.prototype,
		VirtualHTMLFormControlsCollection.prototype,
		VirtualTokenList.prototype,
		VirtualStyleDeclaration.prototype,
		VirtualRange.prototype,
		VirtualEvent.prototype,
		VirtualCustomEvent.prototype,
		VirtualUIEvent.prototype,
		VirtualMouseEvent.prototype,
		VirtualPointerEvent.prototype,
		VirtualKeyboardEvent.prototype,
		VirtualMutationObserver.prototype,
		VirtualHTMLElement.prototype,
		VirtualSVGElement.prototype,
		VirtualHTMLAnchorElement.prototype,
		VirtualHTMLAudioElement.prototype,
		VirtualHTMLButtonElement.prototype,
		VirtualHTMLDetailsElement.prototype,
		VirtualHTMLDialogElement.prototype,
		VirtualHTMLFormElement.prototype,
		VirtualHTMLIFrameElement.prototype,
		VirtualHTMLImageElement.prototype,
		VirtualHTMLInputElement.prototype,
		VirtualHTMLLinkElement.prototype,
		VirtualHTMLMetaElement.prototype,
		VirtualHTMLOptionElement.prototype,
		VirtualHTMLScriptElement.prototype,
		VirtualHTMLSelectElement.prototype,
		VirtualHTMLSlotElement.prototype,
		VirtualHTMLStyleElement.prototype,
		VirtualHTMLTableElement.prototype,
		VirtualHTMLTemplateElement.prototype,
		VirtualHTMLTextAreaElement.prototype,
		VirtualHTMLVideoElement.prototype,
		VirtualAttributeTokenList.prototype,
	];
	const charDataProto = Object.getPrototypeOf(VirtualText.prototype) as
		object | null;
	if (charDataProto && charDataProto !== VirtualNode.prototype) {
		protos.push(charDataProto);
	}
	return protos;
}

function captureVdomProtoBaselines(): void {
	if (VDOM_PROTO_BASELINES.size > 0) return;
	for (const proto of getSharedVdomPrototypes()) {
		const map = new Map<string | symbol, PropertyDescriptor>();
		for (const key of Reflect.ownKeys(proto)) {
			const desc = Object.getOwnPropertyDescriptor(proto, key);
			if (desc) map.set(key, desc);
		}
		VDOM_PROTO_BASELINES.set(proto, map);
	}
}

function restoreVdomProtoBaselines(): void {
	for (const [proto, baseline] of VDOM_PROTO_BASELINES) {
		for (const key of Reflect.ownKeys(proto)) {
			if (!baseline.has(key)) {
				try {
					Reflect.deleteProperty(proto, key);
				} catch {
					// Ignore non-configurable properties.
				}
			}
		}
		for (const [key, desc] of baseline) {
			const cur = Object.getOwnPropertyDescriptor(proto, key);
			if (
				!cur ||
				cur.value !== desc.value ||
				cur.get !== desc.get ||
				cur.set !== desc.set ||
				cur.enumerable !== desc.enumerable ||
				cur.writable !== desc.writable ||
				cur.configurable !== desc.configurable
			) {
				try {
					Object.defineProperty(proto, key, desc);
				} catch {
					// Ignore non-configurable properties.
				}
			}
		}
	}
}

const elementNamedNodeMaps = new WeakMap<VirtualElement, VirtualNamedNodeMap>();

function isBridgePointerEventType(type: string): boolean {
	switch (type) {
		case 'pointerdown':
		case 'pointerup':
		case 'pointermove':
		case 'pointerrawupdate':
		case 'pointerover':
		case 'pointerout':
		case 'pointerenter':
		case 'pointerleave':
		case 'pointercancel':
		case 'gotpointercapture':
		case 'lostpointercapture':
			return true;
		default:
			return false;
	}
}

function isBridgeMouseEventType(type: string): boolean {
	switch (type) {
		case 'click':
		case 'dblclick':
		case 'mousedown':
		case 'mouseup':
		case 'mousemove':
		case 'mouseenter':
		case 'mouseleave':
		case 'mouseover':
		case 'mouseout':
		case 'contextmenu':
			return true;
		default:
			return false;
	}
}

const HTTP_TOKEN_CHAR = new Uint8Array(128);
for (let i = 48; i <= 57; i++) HTTP_TOKEN_CHAR[i] = 1;
for (let i = 65; i <= 90; i++) HTTP_TOKEN_CHAR[i] = 1;
for (let i = 97; i <= 122; i++) HTTP_TOKEN_CHAR[i] = 1;
for (const ch of "!#$%&'*+-.^_`|~") HTTP_TOKEN_CHAR[ch.charCodeAt(0)] = 1;

function isValidHttpHeaderName(name: string): boolean {
	const len = name.length;
	if (len === 0) return false;
	for (let i = 0; i < len; i++) {
		const c = name.charCodeAt(i);
		if (c >= 128 || HTTP_TOKEN_CHAR[c] === 0) return false;
	}
	return true;
}

function isBridgeKeyEventType(type: string): boolean {
	return type === 'keydown' || type === 'keyup' || type === 'keypress';
}
function isBridgeTransitionEventType(type: string): boolean {
	return (
		type === 'transitionrun' ||
		type === 'transitionstart' ||
		type === 'transitionend' ||
		type === 'transitioncancel'
	);
}
function isBridgeAnimationEventType(type: string): boolean {
	return (
		type === 'animationstart' ||
		type === 'animationiteration' ||
		type === 'animationend' ||
		type === 'animationcancel'
	);
}
function isBridgeToggleEventType(type: string): boolean {
	return type === 'beforetoggle' || type === 'toggle';
}

function deriveBridgeLegacyKeyCode(key?: string, code?: string): number {
	if (code) {
		if (code.length === 4 && code.startsWith('Key')) {
			const c = code.charCodeAt(3);
			if (c >= 65 && c <= 90) return c;
		}
		if (code.length === 6 && code.startsWith('Digit')) {
			const c = code.charCodeAt(5);
			if (c >= 48 && c <= 57) return c;
		}
		switch (code) {
			case 'Space':
				return 32;
			case 'Enter':
			case 'NumpadEnter':
				return 13;
			case 'Escape':
				return 27;
			case 'Tab':
				return 9;
			case 'Backspace':
				return 8;
			case 'ShiftLeft':
			case 'ShiftRight':
				return 16;
			case 'ControlLeft':
			case 'ControlRight':
				return 17;
			case 'AltLeft':
			case 'AltRight':
				return 18;
			case 'ArrowLeft':
				return 37;
			case 'ArrowUp':
				return 38;
			case 'ArrowRight':
				return 39;
			case 'ArrowDown':
				return 40;
		}
	}
	if (key) {
		if (key.length === 1) {
			const c = key.charCodeAt(0);
			if (c === 32) return 32;
			if ((c >= 65 && c <= 90) || (c >= 48 && c <= 57)) return c;
			if (c >= 97 && c <= 122) return c - 32;
			if (c > 127) {
				const upper = key.toUpperCase().charCodeAt(0);
				if ((upper >= 65 && upper <= 90) || (upper >= 48 && upper <= 57)) {
					return upper;
				}
			}
		}
		switch (key) {
			case 'Enter':
				return 13;
			case 'Escape':
				return 27;
			case 'Tab':
				return 9;
			case 'Backspace':
				return 8;
			case 'Shift':
				return 16;
			case 'Control':
				return 17;
			case 'Alt':
				return 18;
			case 'ArrowLeft':
				return 37;
			case 'ArrowUp':
				return 38;
			case 'ArrowRight':
				return 39;
			case 'ArrowDown':
				return 40;
		}
	}
	return 0;
}

const historyDispatchByObject = new WeakMap<
	object,
	{
		pushState: (
			state: unknown,
			unused: string,
			url?: string | URL | null,
		) => void;
		replaceState: (
			state: unknown,
			unused: string,
			url?: string | URL | null,
		) => void;
		go: (delta?: number) => void;
		back: () => void;
		forward: () => void;
	}
>();

const bridgeIdlHandlerStore = new WeakMap<
	object,
	Map<string, (ev: VirtualEvent) => void>
>();

function installBridgeIdlHandler(proto: object, eventName: string): void {
	const prop = `on${eventName}`;
	Object.defineProperty(proto, prop, {
		configurable: true,
		enumerable: true,
		get(this: object) {
			return bridgeIdlHandlerStore.get(this)?.get(eventName) ?? null;
		},
		set(this: VirtualEventTarget, next: unknown) {
			let map = bridgeIdlHandlerStore.get(this);
			const prev = map?.get(eventName);
			if (prev) {
				this.removeEventListener(eventName, prev);
				map!.delete(eventName);
			}
			if (typeof next === 'function') {
				const fn = next as (ev: VirtualEvent) => void;
				if (!map) {
					map = new Map();
					bridgeIdlHandlerStore.set(this, map);
				}
				map.set(eventName, fn);
				this.addEventListener(eventName, fn);
			}
		},
	});
}

function normalizeFetchHeaders(
	headersInit?: HeadersInit,
): Record<string, string> {
	if (!headersInit) return {};
	if (typeof Headers === 'function' && headersInit instanceof Headers) {
		const out: Record<string, string> = Object.create(null);
		headersInit.forEach((v, k) => {
			out[k] = v;
		});
		return out;
	}
	const byLower = new Map<string, [string, string]>();
	const put = (k: string, v: string) => {
		byLower.set(k.toLowerCase(), [k, v]);
	};
	if (Array.isArray(headersInit)) {
		for (const pair of headersInit) {
			if (Array.isArray(pair) && pair.length >= 2) {
				put(String(pair[0]), String(pair[1]));
			}
		}
	} else if (typeof headersInit === 'object') {
		const rec = headersInit as Record<string, unknown>;
		if (typeof (rec as { forEach?: unknown }).forEach === 'function') {
			(
				rec as { forEach: (cb: (v: string, k: string) => void) => void }
			).forEach((v, k) => {
				put(k, String(v));
			});
		} else {
			for (const k in rec) {
				if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
				const v = rec[k];
				if (v !== undefined) put(k, String(v));
			}
		}
	}
	const out: Record<string, string> = Object.create(null);
	for (const pair of byLower.values()) {
		out[pair[0]] = pair[1];
	}
	return out;
}

function mergeFetchHeadersCaseInsensitive(
	...sources: Array<Record<string, string> | undefined>
): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	const keyByLower = new Map<string, string>();
	for (let i = 0; i < sources.length; i++) {
		const src = sources[i];
		if (!src) continue;
		for (const k in src) {
			if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
			const lk = k.toLowerCase();
			const prevKey = keyByLower.get(lk);
			if (prevKey !== undefined && prevKey !== k) {
				delete out[prevKey];
			}
			keyByLower.set(lk, k);
			out[k] = src[k];
		}
	}
	return out;
}

let sharedBridgeEncoder: TextEncoder | null = null;
function getBridgeTextEncoder(): TextEncoder {
	if (!sharedBridgeEncoder) sharedBridgeEncoder = new TextEncoder();
	return sharedBridgeEncoder;
}

function hasHeaderCaseInsensitive(
	headers: Record<string, string>,
	name: string,
): boolean {
	const target = name.toLowerCase();
	for (const k in headers) {
		if (
			Object.prototype.hasOwnProperty.call(headers, k) &&
			k.length === target.length &&
			(k === target || k.toLowerCase() === target)
		) {
			return true;
		}
	}
	return false;
}

async function normalizeFetchBody(
	body: BodyInit,
): Promise<{ body: string | Uint8Array; contentType?: string }> {
	if (typeof body === 'string') {
		return { body, contentType: 'text/plain;charset=UTF-8' };
	}
	if (body instanceof Uint8Array) return { body };
	if (body instanceof ArrayBuffer) return { body: new Uint8Array(body) };
	if (ArrayBuffer.isView(body)) {
		return {
			body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
		};
	}
	if (typeof Blob !== 'undefined' && body instanceof Blob) {
		return {
			body: new Uint8Array(await body.arrayBuffer()),
			contentType: body.type || undefined,
		};
	}
	if (
		typeof URLSearchParams !== 'undefined' &&
		body instanceof URLSearchParams
	) {
		return {
			body: body.toString(),
			contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
		};
	}
	if (typeof FormData !== 'undefined' && body instanceof FormData) {
		if (typeof Response === 'function') {
			const res = new Response(body);
			return {
				body: new Uint8Array(await res.arrayBuffer()),
				contentType: res.headers.get('content-type') || undefined,
			};
		}
	}
	if (typeof Response === 'function') {
		const res = new Response(body);
		return {
			body: new Uint8Array(await res.arrayBuffer()),
			contentType: res.headers.get('content-type') || undefined,
		};
	}
	return { body: String(body), contentType: 'text/plain;charset=UTF-8' };
}

function isNullBodyStatus(status: number): boolean {
	return status === 101 || status === 204 || status === 205 || status === 304;
}
let bridgeResponseProtoInitialized = false;

function ensureBridgeResponseProto(): void {
	if (bridgeResponseProtoInitialized) return;
	bridgeResponseProtoInitialized = true;
	if (typeof Response === 'function') {
		Object.setPrototypeOf(BridgeResponse.prototype, Response.prototype);
	}
	markNativePrototype(BridgeResponse, 'Response');
}

class BridgeResponse {
	readonly status: number;
	readonly statusText: string;
	readonly ok: boolean;
	readonly url: string;
	readonly redirected: boolean;
	readonly type: ResponseType = 'basic';
	readonly headers: Headers;

	private readonly _result: WorkerBinaryFetchResult;
	private readonly _requestUrl: string;
	private readonly _rawBytes: Uint8Array;
	private _bodyUsed = false;
	private _decodedText: string | null = null;
	private _stream: ReadableStream<Uint8Array> | null = null;
	private _liveStream: ReadableStream<Uint8Array> | null = null;

	constructor(result: WorkerBinaryFetchResult, requestUrl: string) {
		ensureBridgeResponseProto();
		this._result = result;
		this._requestUrl = requestUrl;
		this.status = Number(result.status);
		this.statusText = String(result.statusText ?? '');
		this.ok = this.status >= 200 && this.status < 300;
		this.url = String(result.url || requestUrl);
		this.redirected = Boolean(result.url && result.url !== requestUrl);
		this.headers =
			typeof Headers === 'function'
				? new Headers(result.headers)
				: (result.headers as unknown as Headers);
		this._rawBytes =
			result.body instanceof Uint8Array
				? result.body
				: new Uint8Array(result.body ?? 0);
		if (
			result.bodyStream &&
			typeof result.bodyStream.getReader === 'function'
		) {
			this._liveStream = result.bodyStream;
			this._stream = result.bodyStream;
		}
	}

	get bodyUsed(): boolean {
		return (
			this._bodyUsed ||
			Boolean(this._liveStream?.locked) ||
			Boolean(this._stream?.locked)
		);
	}

	get body(): ReadableStream<Uint8Array> | null {
		if (isNullBodyStatus(this.status)) {
			return null;
		}
		if (this._liveStream) {
			return this._liveStream;
		}
		if (!this._stream && typeof ReadableStream === 'function') {
			const raw = this._rawBytes;
			let pulled = false;
			this._stream = new ReadableStream<Uint8Array>(
				{
					pull: (controller) => {
						if (pulled) return;
						pulled = true;
						this._bodyUsed = true;
						if (raw.byteLength > 0) {
							controller.enqueue(this.copyBytes());
						}
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			);
		}
		return this._stream;
	}

	private async readLiveStreamBytes(): Promise<Uint8Array<ArrayBuffer>> {
		const stream = this._liveStream!;
		const reader = stream.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.byteLength > 0) {
					chunks.push(value);
					total += value.byteLength;
				}
			}
		} finally {
			reader.releaseLock();
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (let i = 0; i < chunks.length; i++) {
			merged.set(chunks[i], offset);
			offset += chunks[i].byteLength;
		}
		return merged;
	}

	private copyBuffer(): ArrayBuffer {
		const b = this._rawBytes;
		if (b.buffer instanceof ArrayBuffer) {
			return b.slice().buffer;
		}
		const copy = new Uint8Array(b.byteLength);
		copy.set(b);
		return copy.buffer;
	}

	private copyBytes(): Uint8Array<ArrayBuffer> {
		const copy = new Uint8Array(this._rawBytes.byteLength);
		copy.set(this._rawBytes);
		return copy;
	}

	private consumeBody(): void {
		if (this._bodyUsed || this._liveStream?.locked) {
			throw new TypeError(
				"Failed to execute body read on 'Response': body stream already locked or used",
			);
		}
		this._bodyUsed = true;
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		this.consumeBody();
		if (this._liveStream) {
			const bytes = await this.readLiveStreamBytes();
			return bytes.buffer;
		}
		return this.copyBuffer();
	}

	async bytes(): Promise<Uint8Array<ArrayBuffer>> {
		this.consumeBody();
		if (this._liveStream) {
			return this.readLiveStreamBytes();
		}
		return this.copyBytes();
	}

	async text(): Promise<string> {
		this.consumeBody();
		if (this._liveStream) {
			const bytes = await this.readLiveStreamBytes();
			return sharedUtf8Decoder.decode(bytes);
		}
		if (this._decodedText === null) {
			this._decodedText = sharedUtf8Decoder.decode(this._rawBytes);
		}
		return this._decodedText;
	}

	async json(): Promise<unknown> {
		return JSON.parse(await this.text());
	}

	async blob(): Promise<Blob> {
		this.consumeBody();
		const contentType =
			this.headers && typeof this.headers.get === 'function'
				? this.headers.get('content-type') || ''
				: '';
		const bytes = this._liveStream
			? await this.readLiveStreamBytes()
			: this.copyBytes();
		return new Blob([bytes], { type: contentType });
	}

	async formData(): Promise<FormData> {
		this.consumeBody();
		if (typeof Response === 'function') {
			const buf = this._liveStream
				? (await this.readLiveStreamBytes()).buffer
				: this.copyBuffer();
			return new Response(buf, {
				headers: this.headers,
			}).formData();
		}
		throw new TypeError('FormData is unavailable in this environment');
	}

	clone(): BridgeResponse {
		if (this._bodyUsed || this._liveStream?.locked || this._stream?.locked) {
			throw new TypeError(
				"Failed to execute 'clone' on 'Response': Response body is already used",
			);
		}
		if (this._liveStream && typeof this._liveStream.tee === 'function') {
			const [s1, s2] = this._liveStream.tee();
			this._liveStream = s1;
			this._stream = s1;
			return new BridgeResponse(
				{ ...this._result, bodyStream: s2 },
				this._requestUrl,
			);
		}
		return new BridgeResponse(this._result, this._requestUrl);
	}
}

async function resolveWasmSourceBuffer(
	source: Response | PromiseLike<Response>,
): Promise<ArrayBuffer> {
	const res = await source;
	if (
		!res ||
		typeof (res as { arrayBuffer?: unknown }).arrayBuffer !== 'function'
	) {
		throw new TypeError(
			'Failed to execute WebAssembly streaming: invalid Response source',
		);
	}
	if (
		typeof (res as { ok?: unknown }).ok === 'boolean' &&
		!(res as { ok: boolean }).ok
	) {
		throw new TypeError(
			`HTTP error! status: ${String((res as { status?: unknown }).status ?? '')}`,
		);
	}
	// Read from a clone so a failing compile/instantiate leaves the caller's
	// Response readable for non-streaming fallback paths (e.g. libdiscore-wasm).
	if (typeof res.clone === 'function' && !res.bodyUsed && !res.body?.locked) {
		return await res.clone().arrayBuffer();
	}
	return await res.arrayBuffer();
}

function installWebAssemblyStreaming(target: Record<string, unknown>): void {
	const baseWasm = (
		target.WebAssembly && typeof target.WebAssembly === 'object'
			? target.WebAssembly
			: globalThis.WebAssembly
	) as typeof WebAssembly | undefined;
	if (!baseWasm) return;

	const compileStreaming = markNative(
		async function compileStreaming(
			source: Response | PromiseLike<Response>,
		): Promise<WebAssembly.Module> {
			const buf = await resolveWasmSourceBuffer(source);
			return baseWasm.compile(buf);
		},
		'compileStreaming',
		1,
	);
	const instantiateStreaming = markNative(
		async function instantiateStreaming(
			source: Response | PromiseLike<Response>,
			importObject?: WebAssembly.Imports,
		): Promise<WebAssembly.WebAssemblyInstantiatedSource> {
			const buf = await resolveWasmSourceBuffer(source);
			return importObject === undefined
				? baseWasm.instantiate(buf)
				: baseWasm.instantiate(buf, importObject);
		},
		'instantiateStreaming',
		1,
	);

	const guestWasm: Record<string | symbol, unknown> = {};
	for (const key of Reflect.ownKeys(baseWasm)) {
		const desc = Object.getOwnPropertyDescriptor(baseWasm, key);
		if (desc) {
			Object.defineProperty(guestWasm, key, desc);
		}
	}
	Object.defineProperty(guestWasm, 'compileStreaming', {
		value: compileStreaming,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	Object.defineProperty(guestWasm, 'instantiateStreaming', {
		value: instantiateStreaming,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	defineGlobal(target, 'WebAssembly', guestWasm);
	if (
		target.WebAssembly !== guestWasm &&
		target.WebAssembly &&
		typeof target.WebAssembly === 'object' &&
		target.WebAssembly !== globalThis.WebAssembly
	) {
		try {
			Object.defineProperty(target.WebAssembly, 'compileStreaming', {
				value: compileStreaming,
				writable: true,
				enumerable: true,
				configurable: true,
			});
			Object.defineProperty(target.WebAssembly, 'instantiateStreaming', {
				value: instantiateStreaming,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		} catch {
			// Ignore non-configurable WebAssembly namespace in host-restricted contexts.
		}
	}
}

/**
 * Installs a VirtualDocument-backed DOM and Web Platform global surface onto
 * `target` (a StompRealm global object or plain compartment object).
 * Never mutates host `globalThis` outside `target`.
 */
export function installWorkerDomGlobals(
	target: Record<string, unknown>,
	options: WorkerDomBridgeOptions,
): WorkerDomBridgeHandle {
	installNativeToString(target);
	// Under runtimes where indirect `env.Array.from` / `env.Array.of` /
	// `env.String.raw` / `env.Reflect.*` are not yet attached on the constructor
	// object (while direct calls hit compiler fast-paths), wire them up once so
	// StompRealm-lowered guest code (`__vdom_env__.Array.from(...)`, etc.) works.
	const arrCtor = Array as unknown as Record<string, unknown>;
	if (typeof arrCtor.from !== 'function') {
		arrCtor.from = markNative(
			function from(
				items: unknown,
				mapFn?: (v: unknown, k: number) => unknown,
				thisArg?: unknown,
			): unknown[] {
				return mapFn !== undefined
					? Array.from(items as ArrayLike<unknown>, mapFn, thisArg)
					: Array.from(items as ArrayLike<unknown>);
			},
			'from',
			1,
		);
	}
	if (typeof arrCtor.of !== 'function') {
		arrCtor.of = markNative(
			function of(...items: unknown[]): unknown[] {
				return items;
			},
			'of',
			0,
		);
	}
	const strCtor = String as unknown as Record<string, unknown>;
	if (typeof strCtor.raw !== 'function') {
		strCtor.raw = markNative(
			function raw(
				template: { raw: ArrayLike<string> },
				...substitutions: unknown[]
			): string {
				const rawStrings = template?.raw;
				if (!rawStrings) return '';
				const len = Number(rawStrings.length) >>> 0;
				if (len === 0) return '';
				let out = String(rawStrings[0] ?? '');
				for (let i = 1; i < len; i++) {
					if (i - 1 < substitutions.length) {
						out += String(substitutions[i - 1]);
					}
					out += String(rawStrings[i] ?? '');
				}
				return out;
			},
			'raw',
			1,
		);
	}
	const existingReflect = target.Reflect as Record<string, unknown> | undefined;
	if (
		!existingReflect ||
		typeof existingReflect.apply !== 'function' ||
		typeof existingReflect.construct !== 'function'
	) {
		const reflectObj: Record<string, unknown> = {
			apply: markNative(
				function apply(
					fn: (...a: unknown[]) => unknown,
					thisArg: unknown,
					args: ArrayLike<unknown>,
				): unknown {
					return Function.prototype.apply.call(fn, thisArg, args);
				},
				'apply',
				3,
			),
			construct: markNative(
				function construct(
					ctor: new (...a: unknown[]) => unknown,
					args: ArrayLike<unknown>,
					newTarget?: new (...a: unknown[]) => unknown,
				): unknown {
					return newTarget !== undefined
						? Reflect.construct(ctor, args, newTarget)
						: Reflect.construct(ctor, args);
				},
				'construct',
				2,
			),
			defineProperty: markNative(
				function defineProperty(
					obj: object,
					key: PropertyKey,
					desc: PropertyDescriptor,
				): boolean {
					return Reflect.defineProperty(obj, key, desc);
				},
				'defineProperty',
				3,
			),
			deleteProperty: markNative(
				function deleteProperty(obj: object, key: PropertyKey): boolean {
					return Reflect.deleteProperty(obj, key);
				},
				'deleteProperty',
				2,
			),
			get: markNative(
				function get(
					obj: object,
					key: PropertyKey,
					receiver?: unknown,
				): unknown {
					return arguments.length >= 3
						? Reflect.get(obj, key, receiver)
						: Reflect.get(obj, key);
				},
				'get',
				2,
			),
			getOwnPropertyDescriptor: markNative(
				function getOwnPropertyDescriptor(
					obj: object,
					key: PropertyKey,
				): PropertyDescriptor | undefined {
					return Reflect.getOwnPropertyDescriptor(obj, key);
				},
				'getOwnPropertyDescriptor',
				2,
			),
			getPrototypeOf: markNative(
				function getPrototypeOf(obj: object): object | null {
					return Reflect.getPrototypeOf(obj);
				},
				'getPrototypeOf',
				1,
			),
			has: markNative(
				function has(obj: object, key: PropertyKey): boolean {
					return key in obj;
				},
				'has',
				2,
			),
			isExtensible: markNative(
				function isExtensible(obj: object): boolean {
					return Reflect.isExtensible(obj);
				},
				'isExtensible',
				1,
			),
			ownKeys: markNative(
				function ownKeys(obj: object): (string | symbol)[] {
					return Reflect.ownKeys(obj);
				},
				'ownKeys',
				1,
			),
			preventExtensions: markNative(
				function preventExtensions(obj: object): boolean {
					return Reflect.preventExtensions(obj);
				},
				'preventExtensions',
				1,
			),
			set: markNative(
				function set(
					obj: object,
					key: PropertyKey,
					value: unknown,
					receiver?: unknown,
				): boolean {
					return arguments.length >= 4
						? Reflect.set(obj, key, value, receiver)
						: Reflect.set(obj, key, value);
				},
				'set',
				3,
			),
			setPrototypeOf: markNative(
				function setPrototypeOf(obj: object, proto: object | null): boolean {
					return Reflect.setPrototypeOf(obj, proto);
				},
				'setPrototypeOf',
				2,
			),
		};
		defineGlobal(target, 'Reflect', reflectObj);
	}
	const { doc, styleEngine } = options;

	let viewportWidth = options.innerWidth ?? 1280;
	let viewportHeight = options.innerHeight ?? 720;

	const isFullViewportWidth = (v: string): boolean =>
		v === '100%' || v === '100vw' || v === '100cqw' || v === '100dvw';
	const isFullViewportHeight = (v: string): boolean =>
		v === '100%' || v === '100vh' || v === '100cqh' || v === '100dvh';

	// When a fullscreen fixed/absolute element (like an Emscripten WebGL
	// canvas with `#canvas { position: fixed; width: 100%; height: 100% }`)
	// has no inline width/height (including when the page temporarily clears
	// `style.width = ""` and synchronously calls `getBoundingClientRect()`),
	// the cached host rect may still reflect the previous inline px size or
	// pre-CSS 300x150 default. Return the live viewport box instead.
	// Fast-path: only check `canvas` / `video` / `iframe` / direct root children
	// (or elements already marked `position: fixed`/`absolute` inline) so routine
	// `IntersectionObserver`/`ResizeObserver` geometry polls on 150+ normal DOM
	// nodes (e.g. YouTube thumbnails, lockups) do NOT invoke expensive full-tree
	// `styleEngine.getComputedStyle(node)` on every `_readGeometry()` call!
	let inFullViewportFallback = false;
	const applyFullViewportCssFallback = (
		nodeId: number,
		geom: VirtualGeometryMetrics | null,
	): VirtualGeometryMetrics | null => {
		if (inFullViewportFallback) return geom;
		const node = doc.getNodeById(nodeId);
		if (!(node instanceof VirtualElement)) return geom;
		if (
			geom &&
			Math.abs(geom.width - viewportWidth) < 1 &&
			Math.abs(geom.height - viewportHeight) < 1
		) {
			return geom;
		}
		const tag = node.localName;
		const isRootChild =
			node.parentNode === doc.body || node.parentNode === doc.documentElement;
		const inlinePos = node.style
			.getPropertyValue('position')
			.trim()
			.toLowerCase();
		if (
			tag !== 'canvas' &&
			tag !== 'video' &&
			tag !== 'iframe' &&
			!isRootChild &&
			inlinePos !== 'fixed' &&
			inlinePos !== 'absolute'
		) {
			return geom;
		}
		const rawInlineW = node.style.getPropertyValue('width');
		if (rawInlineW !== '' && !isFullViewportWidth(rawInlineW)) {
			const inlineW = rawInlineW.trim().toLowerCase();
			if (inlineW !== '' && !isFullViewportWidth(inlineW)) return geom;
		}
		const rawInlineH = node.style.getPropertyValue('height');
		if (rawInlineH !== '' && !isFullViewportHeight(rawInlineH)) {
			const inlineH = rawInlineH.trim().toLowerCase();
			if (inlineH !== '' && !isFullViewportHeight(inlineH)) return geom;
		}
		if (
			inlinePos !== 'fixed' &&
			inlinePos !== 'absolute' &&
			styleEngine.hasLargeUncompiledSheets()
		) {
			return geom;
		}
		inFullViewportFallback = true;
		let wVal: string;
		let hVal: string;
		try {
			const computed = styleEngine.getComputedStyle(node);
			const rawPos = computed.getPropertyValue('position');
			let isFixed = false;
			let isRootAbs = false;
			switch (rawPos) {
				case 'fixed':
					isFixed = true;
					break;
				case 'absolute':
					isRootAbs = isRootChild;
					break;
				case 'static':
				case 'relative':
				case 'sticky':
					return geom;
				default: {
					const pos = rawPos.trim().toLowerCase();
					isFixed = pos === 'fixed';
					isRootAbs = pos === 'absolute' && isRootChild;
					break;
				}
			}
			if (!isFixed && !isRootAbs) return geom;
			const rawWVal = computed.getPropertyValue('width');
			const rawHVal = computed.getPropertyValue('height');
			wVal =
				rawWVal === '' || isFullViewportWidth(rawWVal) || rawWVal === 'auto'
					? rawWVal
					: rawWVal.trim().toLowerCase();
			hVal =
				rawHVal === '' || isFullViewportHeight(rawHVal) || rawHVal === 'auto'
					? rawHVal
					: rawHVal.trim().toLowerCase();
		} finally {
			inFullViewportFallback = false;
		}
		if (!isFullViewportWidth(wVal) || !isFullViewportHeight(hVal)) {
			return geom;
		}
		doc._onHostLayoutSync(nodeId, false);
		return {
			x: geom?.x ?? 0,
			y: geom?.y ?? 0,
			width: viewportWidth,
			height: viewportHeight,
			scrollTop: geom?.scrollTop ?? 0,
			scrollLeft: geom?.scrollLeft ?? 0,
		};
	};

	let syncCache: Map<
		number,
		{ version: number; metrics: VirtualGeometryMetrics | null }
	> | null = null;
	let dirtyLayoutNodes: Set<number> | null = null;
	let trackedLayoutVersion = doc._layoutMutationVersion;
	if (options.syncLayout || options.geometryCache) {
		const cache = options.geometryCache ?? null;
		const syncLayout = options.syncLayout ?? null;
		const getExtendedLayout = options.getExtendedLayout ?? null;
		const mergeExtendedLayout = (
			nodeId: number,
			geom: VirtualGeometryMetrics | null,
		): VirtualGeometryMetrics | null => {
			if (!geom || !getExtendedLayout) return geom;
			const ext = getExtendedLayout(nodeId);
			if (!ext) return geom;
			return {
				...geom,
				offsetTop: geom.offsetTop ?? ext.offsetTop,
				offsetLeft: geom.offsetLeft ?? ext.offsetLeft,
				offsetParentNodeId:
					geom.offsetParentNodeId !== undefined
						? geom.offsetParentNodeId
						: ext.offsetParentNodeId,
				scrollWidth: geom.scrollWidth ?? ext.scrollWidth,
				scrollHeight: geom.scrollHeight ?? ext.scrollHeight,
				clientWidth: geom.clientWidth ?? ext.clientWidth,
				clientHeight: geom.clientHeight ?? ext.clientHeight,
			};
		};
		syncCache = new Map<
			number,
			{ version: number; metrics: VirtualGeometryMetrics | null }
		>();
		dirtyLayoutNodes = new Set<number>();
		trackedLayoutVersion = doc._layoutMutationVersion;
		doc.setGeometryReader((nodeId) => {
			if (!syncLayout) {
				const fromCache = cache ? cache.readGeometry(nodeId) : null;
				return applyFullViewportCssFallback(
					nodeId,
					mergeExtendedLayout(nodeId, fromCache),
				);
			}
			const version = doc._layoutMutationVersion;
			const hasUntrackedBump = version !== trackedLayoutVersion;
			const isExplicitlyDirty = dirtyLayoutNodes!.has(nodeId);
			const cached = syncCache!.get(nodeId);
			if (
				!isExplicitlyDirty &&
				!hasUntrackedBump &&
				cached &&
				cached.version === version &&
				cached.metrics
			) {
				return applyFullViewportCssFallback(
					nodeId,
					mergeExtendedLayout(nodeId, cached.metrics),
				);
			}
			const fromCache = cache ? cache.readGeometry(nodeId) : null;
			if (!isExplicitlyDirty && !hasUntrackedBump && fromCache) {
				return applyFullViewportCssFallback(
					nodeId,
					mergeExtendedLayout(nodeId, fromCache),
				);
			}
			if (isExplicitlyDirty || !fromCache || hasUntrackedBump) {
				dirtyLayoutNodes!.delete(nodeId);
				const live = syncLayout(nodeId);
				if (live) {
					const prev = cached?.metrics ?? fromCache;
					doc._onHostLayoutSync(
						nodeId,
						!prev ||
							prev.x !== live.x ||
							prev.y !== live.y ||
							prev.width !== live.width ||
							prev.height !== live.height ||
							(prev.scrollTop ?? 0) !== (live.scrollTop ?? 0) ||
							(prev.scrollLeft ?? 0) !== (live.scrollLeft ?? 0),
					);
					const nextVersion = doc._layoutMutationVersion;
					trackedLayoutVersion = nextVersion;
					syncCache!.set(nodeId, { version: nextVersion, metrics: live });
					cache?.writeGeometry(nodeId, {
						x: live.x,
						y: live.y,
						width: live.width,
						height: live.height,
						scrollTop: live.scrollTop ?? 0,
						scrollLeft: live.scrollLeft ?? 0,
					});
					if (nodeId === doc.documentElement?.nodeId) {
						scrollX =
							typeof live.scrollLeft === 'number' &&
							Number.isFinite(live.scrollLeft) &&
							live.scrollLeft > 0
								? live.scrollLeft
								: 0;
						scrollY =
							typeof live.scrollTop === 'number' &&
							Number.isFinite(live.scrollTop) &&
							live.scrollTop > 0
								? live.scrollTop
								: 0;
						doc.documentElement._syncHostScroll(scrollX, scrollY);
					}
					return applyFullViewportCssFallback(nodeId, live);
				}
				if (hasUntrackedBump) {
					trackedLayoutVersion = version;
				}
				const merged = mergeExtendedLayout(nodeId, fromCache);
				syncCache!.set(nodeId, { version, metrics: fromCache });
				return applyFullViewportCssFallback(nodeId, merged);
			}
			return applyFullViewportCssFallback(
				nodeId,
				mergeExtendedLayout(nodeId, fromCache),
			);
		});
	}

	let currentUrl = options.url || doc.url || 'about:blank';
	let currentOrigin = options.origin || parseUrlSafe(currentUrl).origin;
	const windowProxy = resolveTargetWindowProxy(target);
	let remoteParentProxy: Record<string, unknown> | null = null;
	const siblingWindowProxies = new Map<number, Record<string, unknown>>();
	const getOrCreateSiblingProxy = (
		siblingNodeId: number,
		siblingName: string,
		siblingOrigin: string,
	): Record<string, unknown> => {
		const existing = siblingWindowProxies.get(siblingNodeId);
		if (existing) return existing;
		const siblingProxy = createRestrictedWindowProxy({
			getCallerOrigin: () => currentOrigin,
			getTargetOrigin: () => siblingOrigin || 'null',
			isSameOrigin: () => false,
			getParent: () => remoteParentProxy ?? windowProxy,
			getTop: () => remoteParentProxy ?? windowProxy,
			getOpener: () => null,
			getLength: () => 0,
			isClosed: () => disposed,
			navigateFn: () => {},
			postMessageFn: (message, targetOriginOrOptions, transfer) => {
				options.onSiblingPostMessage?.(
					siblingNodeId,
					siblingName,
					message,
					targetOriginOrOptions,
					transfer,
				);
			},
		});
		siblingWindowProxies.set(siblingNodeId, siblingProxy);
		return siblingProxy;
	};
	if (!options.parent && options.isChildFrame && options.onParentPostMessage) {
		const onParentPostMessage = options.onParentPostMessage;
		const remoteParentOrigin = options.parentOrigin || 'null';
		remoteParentProxy = createRestrictedWindowProxy({
			getCallerOrigin: () => currentOrigin,
			getTargetOrigin: () => remoteParentOrigin,
			isSameOrigin: () => false,
			getParent: () => remoteParentProxy,
			getTop: () => remoteParentProxy,
			getOpener: () => null,
			getLength: () => Math.max(1, options.getSiblingFrames?.().length ?? 1),
			getNamedOrIndexedChild: (prop) => {
				const siblings = options.getSiblingFrames?.() ?? [];
				const idx = parseStyleSheetListIndex(prop);
				if (siblings.length === 0) {
					return idx === 0 ? windowProxy : undefined;
				}
				if (idx >= 0) {
					if (idx < siblings.length) {
						const s = siblings[idx];
						return getOrCreateSiblingProxy(s.nodeId, s.name, s.origin);
					}
					return undefined;
				}
				for (let i = 0; i < siblings.length; i++) {
					const s = siblings[i];
					if (s.name && s.name === prop) {
						return getOrCreateSiblingProxy(s.nodeId, s.name, s.origin);
					}
				}
				return undefined;
			},
			isClosed: () => disposed,
			navigateFn: () => {},
			postMessageFn: (message, targetOriginOrOptions, transfer) => {
				onParentPostMessage(message, targetOriginOrOptions, transfer);
			},
		});
	}
	const parentWindowProxy = options.parent ?? remoteParentProxy ?? windowProxy;
	const topWindowProxy = options.top ?? remoteParentProxy ?? windowProxy;
	const isCompartmentMode = installGuestStackSanitizer(
		target,
		() => currentUrl,
	);
	let devicePixelRatio = options.devicePixelRatio ?? 1;
	const colorScheme = options.colorScheme ?? 'light';
	let scrollX = 0;
	let scrollY = 0;
	let currentScript: VirtualElement | null = null;
	let windowClosed = false;
	let disposed = false;
	let docVisibilityState: 'visible' | 'hidden' = 'visible';
	let docHasFocus = true;
	let hasOpener = Boolean(options.hasOpener);
	let openerClosed = false;
	let openerProxy: Record<string, unknown> | null = null;
	let openerOverrideSet = false;
	let openerOverrideValue: unknown = null;
	let nextPopupSeq = 1;
	const popupsById = new Map<
		string,
		{
			proxy: Record<string, unknown>;
			setClosed: (closed: boolean) => void;
			setUrl: (url: string) => void;
		}
	>();

	const windowEvents = new VirtualEventTarget();
	const openBroadcastChannels = new Set<BridgeBroadcastChannel>();
	const openWebSockets = new Map<
		number,
		{
			readyState: number;
			protocol: string;
			extensions: string;
			binaryType: 'blob' | 'arraybuffer';
			_origin: string;
			onopen: ((ev: VirtualEvent) => void) | null;
			onmessage: ((ev: VirtualEvent) => void) | null;
			onerror: ((ev: VirtualEvent) => void) | null;
			onclose: ((ev: VirtualEvent) => void) | null;
			dispatchEvent(ev: VirtualEvent): boolean;
		}
	>();
	let unsubWsEvents: (() => void) | null = null;
	const activeXhrControllers = new Set<AbortController>();
	const ownedTimers = new Set<ReturnType<typeof setTimeout>>();
	const ownedIntervals = new Set<ReturnType<typeof setInterval>>();
	const ownedRafs = new Set<number>();
	const rafTeardownHooks: Array<() => void> = [];
	const objectUrlBlobs = new Map<string, Blob>();
	const ownedImageBitmaps = new Set<ImageBitmap>();
	interface ImageLoadState {
		gen: number;
		naturalWidth: number;
		naturalHeight: number;
		complete: boolean;
		currentSrc: string;
		bitmap: ImageBitmap | null;
		decodePromise: Promise<void> | null;
	}
	const imageLoadStates = new WeakMap<VirtualElement, ImageLoadState>();
	const hostImageSyncedStates = new WeakMap<
		VirtualElement,
		{ loaded: boolean; src: string }
	>();
	const openedPopups = new Set<WorkerDomBridgeHandle>();
	const childIFrames = new Map<VirtualElement, ChildIFrameRecord>();
	const ownedFrameWindowKeys = new Set<string>();
	const canvasBackings = new WeakMap<
		VirtualElement,
		VirtualHTMLCanvasElement
	>();
	const iframeSandboxLists = new WeakMap<
		VirtualElement,
		VirtualAttributeTokenList
	>();
	let syncingCanvasAttr = false;

	interface ChildIFrameRecord {
		element: VirtualElement;
		windowProxy: Record<string, unknown>;
		childHandle: WorkerDomBridgeHandle | null;
		childTarget: Record<string, unknown> | null;
		childRealm: StompRealm | null;
		lastSrc: string;
		lastSrcdoc: string;
		delegatedToChildWorker: boolean;
		closed: boolean;
		dispose: () => void;
	}

	// Preserve existing cookie accessor if StompRealm already installed one.
	const priorDoc = target.document as { cookie?: string } | undefined;
	const hasPriorCookie =
		Boolean(priorDoc) &&
		typeof priorDoc === 'object' &&
		'cookie' in (priorDoc as object);
	const cookieJar = options.cookieJar ?? new VirtualCookieJar();
	const fallbackCookies = new Map<string, string>();
	const resolveCookieUrl = (): URL => {
		const parsed = parseUrlSafe(currentUrl);
		if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
			return parsed;
		}
		if (currentOrigin && currentOrigin !== 'null') {
			return parseUrlSafe(currentOrigin);
		}
		return parsed;
	};
	if (options.initialCookies) {
		const raw = String(options.initialCookies);
		const cookieUrl = resolveCookieUrl();
		const len = raw.length;
		let pos = 0;
		while (pos <= len) {
			const semi = raw.indexOf(';', pos);
			let end = semi === -1 ? len : semi;
			let start = pos;
			while (start < end && raw.charCodeAt(start) <= 32) start++;
			while (end > start && raw.charCodeAt(end - 1) <= 32) end--;
			if (start < end) {
				const trimmed = raw.slice(start, end);
				parseCookieAssignment(fallbackCookies, trimmed);
				try {
					cookieJar.setCookie(trimmed, cookieUrl, false);
				} catch {
					// Ignore unparseable seed cookies.
				}
				if (hasPriorCookie && priorDoc) {
					try {
						priorDoc.cookie = trimmed;
					} catch {
						// Ignore if prior document cookie setter fails.
					}
				}
			}
			if (semi === -1) break;
			pos = semi + 1;
		}
	}

	const getCookie = (): string => {
		if (hasPriorCookie && priorDoc) {
			try {
				return String(priorDoc.cookie ?? '');
			} catch {
				return '';
			}
		}
		if (options.cookieJar) {
			try {
				const url = resolveCookieUrl();
				if (url.protocol === 'http:' || url.protocol === 'https:') {
					const jarStr = cookieJar.getCookieHeader(url, false);
					if (jarStr || fallbackCookies.size === 0) return jarStr;
				}
			} catch {
				// Fall back to local cookie map if jar lookup fails.
			}
		}
		return serializeCookieMap(fallbackCookies);
	};

	const setCookie = (value: string): void => {
		const raw = String(value);
		try {
			cookieJar.setCookie(raw, resolveCookieUrl(), false);
		} catch {
			// Ignore malformed cookie strings in the jar mirror.
		}
		let wrotePrior = false;
		if (hasPriorCookie && priorDoc) {
			try {
				priorDoc.cookie = raw;
				wrotePrior = true;
			} catch {
				// Fall back to in-memory cookie map if prior document throws.
			}
		}
		if (!wrotePrior) {
			parseCookieAssignment(fallbackCookies, raw);
		}
		options.onCookieChange?.(getCookie(), raw);
	};

	const updateUrlState = (
		nextUrl: string,
		meta?: { replace?: boolean },
	): void => {
		const resolved = parseUrlSafe(nextUrl, currentUrl);
		const changed = resolved.href !== currentUrl;
		currentUrl = resolved.href;
		if (resolved.origin && resolved.origin !== 'null') {
			currentOrigin = resolved.origin;
		}
		doc._setUrlAndOrigin(currentUrl, currentOrigin);
		if (changed) {
			options.onUrlChange?.(currentUrl, meta);
		}
	};

	const getBaseUri = (): string => {
		const docBase = doc.baseURI;
		if (docBase && docBase !== 'about:blank') return docBase;
		return currentUrl;
	};

	// --- Location ---
	const locDesc = Object.getOwnPropertyDescriptor(target, 'location');
	const canReplaceLocation = !locDesc || locDesc.configurable;
	const existingLocation = !canReplaceLocation
		? (target.location as Record<string, unknown> | undefined)
		: undefined;
	const ancestorOriginList = Array.isArray(options.ancestorOrigins)
		? (() => {
				const raw = options.ancestorOrigins;
				const len = raw.length;
				for (let i = 0; i < len; i++) {
					const o = raw[i];
					if (typeof o !== 'string' || o.length === 0) {
						const out = raw.slice(0, i) as string[];
						for (let j = i + 1; j < len; j++) {
							const next = raw[j];
							if (typeof next === 'string' && next.length > 0) out.push(next);
						}
						return out;
					}
				}
				return raw as string[];
			})()
		: [];
	const ancestorOriginsObj: Record<string | number | symbol, unknown> = {
		length: ancestorOriginList.length,
		item(index: number): string | null {
			const i = Number(index);
			return Number.isInteger(i) && i >= 0 && i < ancestorOriginList.length
				? ancestorOriginList[i]
				: null;
		},
		contains(value: string): boolean {
			return ancestorOriginList.includes(String(value));
		},
		[Symbol.iterator]() {
			return ancestorOriginList[Symbol.iterator]();
		},
		[Symbol.toStringTag]: 'DOMStringList',
	};
	for (let i = 0; i < ancestorOriginList.length; i++) {
		ancestorOriginsObj[i] = ancestorOriginList[i];
	}
	Object.freeze(ancestorOriginsObj);

	const isSameDocumentHashNav = (
		rawInput: string,
		resolvedUrl: string,
	): boolean => {
		const prev = parseUrlSafe(currentUrl);
		const next = parseUrlSafe(resolvedUrl);
		if (
			prev.origin !== next.origin ||
			prev.pathname !== next.pathname ||
			prev.search !== next.search
		) {
			return false;
		}
		if (prev.hash !== next.hash) return true;
		let s = 0;
		const len = rawInput.length;
		while (s < len) {
			const c = rawInput.charCodeAt(s);
			if (c === 32 || (c >= 9 && c <= 13)) s++;
			else return c >= 128 ? rawInput.trim().startsWith('#') : c === 35;
		}
		return false;
	};

	const applySameDocumentHashNav = (
		resolvedUrl: string,
		replace: boolean,
	): void => {
		const oldURL = currentUrl;
		if (replace) {
			historyStack[historyIndex] = {
				state: historyStack[historyIndex]?.state ?? null,
				url: resolvedUrl,
			};
		} else if (resolvedUrl !== oldURL) {
			historyStack.length = historyIndex + 1;
			historyStack.push({ state: null, url: resolvedUrl });
			historyIndex = historyStack.length - 1;
		}
		updateUrlState(resolvedUrl, replace ? { replace: true } : undefined);
		if (resolvedUrl !== oldURL) {
			windowEvents.dispatchEvent(
				new VirtualPopStateEvent('popstate', {
					bubbles: false,
					cancelable: false,
					state: historyStack[historyIndex]?.state ?? null,
				}),
			);
			windowEvents.dispatchEvent(
				new VirtualHashChangeEvent('hashchange', {
					bubbles: false,
					cancelable: false,
					oldURL,
					newURL: currentUrl,
				}),
			);
		}
	};

	const locationObj: Record<string, unknown> = existingLocation ?? {
		get ancestorOrigins() {
			return ancestorOriginsObj;
		},
		get href() {
			return currentUrl;
		},
		set href(v: string) {
			const raw = String(v);
			const resolved = parseUrlSafe(raw, currentUrl).href;
			if (startsWithJavascriptScheme(resolved)) {
				options.onNavigate?.(resolved);
				return;
			}
			if (isSameDocumentHashNav(raw, resolved)) {
				applySameDocumentHashNav(resolved, false);
				return;
			}
			updateUrlState(resolved);
			options.onNavigate?.(resolved);
		},
		get origin() {
			return currentOrigin;
		},
		get protocol() {
			return parseUrlSafe(currentUrl).protocol;
		},
		set protocol(v: string) {
			const u = parseUrlSafe(currentUrl);
			u.protocol = String(v);
			updateUrlState(u.href);
			options.onNavigate?.(u.href);
		},
		get host() {
			return parseUrlSafe(currentUrl).host;
		},
		set host(v: string) {
			const u = parseUrlSafe(currentUrl);
			u.host = String(v);
			updateUrlState(u.href);
			options.onNavigate?.(u.href);
		},
		get hostname() {
			return parseUrlSafe(currentUrl).hostname;
		},
		set hostname(v: string) {
			const u = parseUrlSafe(currentUrl);
			u.hostname = String(v);
			updateUrlState(u.href);
			options.onNavigate?.(u.href);
		},
		get port() {
			return parseUrlSafe(currentUrl).port;
		},
		set port(v: string) {
			const u = parseUrlSafe(currentUrl);
			u.port = String(v);
			updateUrlState(u.href);
			options.onNavigate?.(u.href);
		},
		get pathname() {
			return parseUrlSafe(currentUrl).pathname;
		},
		set pathname(v: string) {
			const u = parseUrlSafe(currentUrl);
			u.pathname = String(v);
			updateUrlState(u.href);
			options.onNavigate?.(u.href);
		},
		get search() {
			return parseUrlSafe(currentUrl).search;
		},
		set search(v: string) {
			const u = parseUrlSafe(currentUrl);
			u.search = String(v);
			updateUrlState(u.href);
			options.onNavigate?.(u.href);
		},
		get hash() {
			return parseUrlSafe(currentUrl).hash;
		},
		set hash(v: string) {
			const oldURL = currentUrl;
			const u = parseUrlSafe(currentUrl);
			u.hash = String(v);
			if (u.href === oldURL) return;
			historyStack.length = historyIndex + 1;
			historyStack.push({ state: null, url: u.href });
			historyIndex = historyStack.length - 1;
			updateUrlState(u.href);
			windowEvents.dispatchEvent(
				new VirtualHashChangeEvent('hashchange', {
					bubbles: false,
					cancelable: false,
					oldURL,
					newURL: currentUrl,
				}),
			);
		},
		assign(url: string) {
			const raw = String(url);
			const resolved = parseUrlSafe(raw, getBaseUri()).href;
			if (startsWithJavascriptScheme(resolved)) {
				options.onNavigate?.(resolved);
				return;
			}
			if (isSameDocumentHashNav(raw, resolved)) {
				applySameDocumentHashNav(resolved, false);
				return;
			}
			updateUrlState(resolved);
			options.onNavigate?.(resolved);
		},
		replace(url: string) {
			const raw = String(url);
			const resolved = parseUrlSafe(raw, getBaseUri()).href;
			if (startsWithJavascriptScheme(resolved)) {
				options.onNavigate?.(resolved);
				return;
			}
			if (isSameDocumentHashNav(raw, resolved)) {
				applySameDocumentHashNav(resolved, true);
				return;
			}
			updateUrlState(resolved);
			options.onNavigate?.(resolved);
		},
		reload() {
			options.onNavigate?.(currentUrl);
		},
		toString() {
			return currentUrl;
		},
	};

	// --- Fetch & blob: URL resolution ---
	const makeBlobResponse = (blob: Blob): Response => {
		const headers = new Headers();
		if (blob.type) {
			headers.set('content-type', blob.type);
		}
		return new Response(blob, {
			status: 200,
			statusText: 'OK',
			headers,
		});
	};

	const extractRawUrl = (input: RequestInfo | URL): string => {
		if (typeof input === 'string') return input;
		if (input instanceof URL) return input.href;
		if (input && typeof input === 'object') {
			const inputRec = input as unknown as { href?: unknown; url?: unknown };
			if (typeof inputRec.href === 'string') {
				return inputRec.href;
			}
			if (typeof inputRec.url === 'string') {
				return inputRec.url;
			}
		}
		return String(input);
	};

	const suppressIfDisposed = <T>(p: Promise<T>): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			p.then(
				(val) => {
					if (!disposed) resolve(val);
				},
				(err) => {
					if (!disposed) reject(err);
				},
			);
		});

	const resolveFetch = (): typeof fetch => {
		const rawBaseFetch =
			options.fetchFn ??
			(typeof target.fetch === 'function'
				? (target.fetch as typeof fetch)
				: null);
		const runFetch = async (
			input: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			if (disposed) return new Promise<Response>(() => {});
			const raw = extractRawUrl(input);
			if (raw.startsWith('blob:')) {
				const blob = objectUrlBlobs.get(raw);
				if (!blob) {
					throw new TypeError(`Failed to fetch blob URL: ${raw}`);
				}
				return makeBlobResponse(blob);
			}
			if (options.binaryFetchFn) {
				const binaryFetch = options.binaryFetchFn;
				const baseUri = getBaseUri();
				const resolvedUrl =
					typeof input === 'string'
						? parseUrlSafe(input, baseUri).href
						: input instanceof URL
							? input.href
							: parseUrlSafe(raw, baseUri).href;
				const inputReq =
					input && typeof input === 'object' && !(input instanceof URL)
						? (input as {
								method?: string;
								headers?: HeadersInit;
								body?: unknown;
								bodyUsed?: boolean;
								credentials?: RequestCredentials;
								redirect?: RequestRedirect;
								mode?: RequestMode;
								referrer?: string;
								referrerPolicy?: ReferrerPolicy;
								signal?: AbortSignal;
								arrayBuffer?: () => Promise<ArrayBuffer>;
								clone?: () => { arrayBuffer?: () => Promise<ArrayBuffer> };
							})
						: null;
				const signal = init?.signal ?? inputReq?.signal;
				const getAbortReason = (sig: AbortSignal) =>
					sig.reason ??
					createBridgeDOMException('The operation was aborted.', 'AbortError');
				if (signal?.aborted) {
					throw getAbortReason(signal);
				}
				const method = init?.method ?? inputReq?.method;
				const mergedHeaders = mergeFetchHeadersCaseInsensitive(
					normalizeFetchHeaders(inputReq?.headers),
					normalizeFetchHeaders(init?.headers),
				);
				let bodyPayload: string | Uint8Array | undefined;
				let inferredContentType: string | undefined;
				const upperMethod =
					typeof method === 'string'
						? method === 'GET' ||
							method === 'POST' ||
							method === 'HEAD' ||
							method === 'PUT' ||
							method === 'DELETE' ||
							method === 'OPTIONS' ||
							method === 'PATCH'
							? method
							: method.toUpperCase()
						: 'GET';
				const initBody = init?.body;
				if (initBody !== undefined && initBody !== null) {
					const normalized = await normalizeFetchBody(initBody);
					bodyPayload = normalized.body;
					inferredContentType = normalized.contentType;
				} else if (
					inputReq &&
					upperMethod !== 'GET' &&
					upperMethod !== 'HEAD' &&
					inputReq.bodyUsed !== true &&
					(inputReq.body !== null || !('body' in inputReq))
				) {
					// Firefox does not expose Request.prototype.body (returns undefined
					// and `'body' in req` is false), so probe clone().arrayBuffer() for
					// non-GET/HEAD requests instead of dropping the body.
					const hasExplicitBody =
						inputReq.body !== undefined && inputReq.body !== null;
					if (hasExplicitBody || !('body' in inputReq)) {
						try {
							const cloned =
								typeof inputReq.clone === 'function'
									? inputReq.clone()
									: inputReq;
							if (typeof cloned.arrayBuffer === 'function') {
								const bytes = new Uint8Array(await cloned.arrayBuffer());
								if (hasExplicitBody || bytes.byteLength > 0) {
									bodyPayload = bytes;
								}
							}
						} catch {
							// Ignore already-consumed or non-cloneable Request bodies.
						}
					}
				}
				if (
					inferredContentType &&
					!hasHeaderCaseInsensitive(mergedHeaders, 'content-type')
				) {
					mergedHeaders['content-type'] = inferredContentType;
				}
				const credentials = init?.credentials ?? inputReq?.credentials;
				const redirect = init?.redirect ?? inputReq?.redirect;
				const mode = init?.mode ?? inputReq?.mode;
				const referrer = init?.referrer ?? inputReq?.referrer;
				const referrerPolicy = init?.referrerPolicy ?? inputReq?.referrerPolicy;
				const reqInit: {
					method?: string;
					headers?: Record<string, string>;
					body?: string | Uint8Array;
					credentials?: RequestCredentials;
					redirect?: RequestRedirect;
					mode?: RequestMode;
					referrer?: string;
					referrerPolicy?: ReferrerPolicy;
					signal?: AbortSignal;
					stream?: boolean;
				} = { stream: true };
				if (method !== undefined) reqInit.method = method;
				let hasMergedHeaders = false;
				for (const k in mergedHeaders) {
					if (Object.prototype.hasOwnProperty.call(mergedHeaders, k)) {
						hasMergedHeaders = true;
						break;
					}
				}
				if (hasMergedHeaders) {
					reqInit.headers = mergedHeaders;
				}
				if (bodyPayload !== undefined) reqInit.body = bodyPayload;
				if (credentials !== undefined) reqInit.credentials = credentials;
				if (redirect !== undefined) reqInit.redirect = redirect;
				if (mode !== undefined) reqInit.mode = mode;
				if (referrer !== undefined) reqInit.referrer = referrer;
				if (referrerPolicy !== undefined) {
					reqInit.referrerPolicy = referrerPolicy;
				}
				if (signal) reqInit.signal = signal;

				let res: WorkerBinaryFetchResult;
				if (signal) {
					if (signal.aborted) throw getAbortReason(signal);
					let onAbort: (() => void) | null = null;
					const cleanupAbort = () => {
						if (onAbort) {
							signal.removeEventListener('abort', onAbort);
							onAbort = null;
						}
					};
					try {
						const fetchCall = binaryFetch(resolvedUrl, reqInit);
						fetchCall.then(cleanupAbort, cleanupAbort);
						res = await Promise.race([
							fetchCall,
							new Promise<never>((_resolve, reject) => {
								onAbort = () => {
									reject(getAbortReason(signal));
								};
								signal.addEventListener('abort', onAbort, { once: true });
							}),
						]);
					} finally {
						cleanupAbort();
					}
				} else {
					res = await binaryFetch(resolvedUrl, reqInit);
				}
				return new BridgeResponse(res, resolvedUrl) as unknown as Response;
			}
			if (options.fetchFn) {
				if (typeof input === 'string') {
					return options.fetchFn(parseUrlSafe(input, currentUrl).href, init);
				}
				if (input instanceof URL) {
					return options.fetchFn(input.href, init);
				}
				return options.fetchFn(input, init);
			}
			if (rawBaseFetch) {
				return rawBaseFetch(input, init);
			}
			throw new TypeError('fetch is not configured');
		};
		const fetchImpl = (
			input: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			if (disposed) return new Promise<Response>(() => {});
			return suppressIfDisposed(runFetch(input, init));
		};
		return markNative(fetchImpl as typeof fetch, 'fetch', 1);
	};

	const boundFetch: typeof fetch | null =
		options.binaryFetchFn || options.fetchFn ? resolveFetch() : null;

	// --- Custom Elements Registry ---
	const customElementDefs = new Map<string, CustomElementConstructorLike>();
	const customElementObserved = new Map<string, Set<string>>();
	const customElementTagByCtor = new WeakMap<
		CustomElementConstructorLike,
		string
	>();
	const customElementWaiters = new Map<
		string,
		Array<(ctor: CustomElementConstructorLike) => void>
	>();
	const upgradedElements = new WeakSet<VirtualElement>();
	const upgradingElements = new WeakSet<VirtualElement>();
	const connectedCustomElements = new WeakSet<VirtualElement>();
	const pendingCustomElementStack: VirtualElement[] = [];

	type CustomElementInstance = VirtualElement & {
		connectedCallback?: () => void;
		disconnectedCallback?: () => void;
		attributeChangedCallback?: (
			name: string,
			oldValue: string | null,
			newValue: string | null,
		) => void;
	};

	let customElementUpgradeErrorCount = 0;
	const upgradeElement = (el: VirtualElement, invokeConnected = true): void => {
		if (upgradedElements.has(el) || upgradingElements.has(el)) return;
		const ctor = customElementDefs.get(el.localName);
		if (!ctor) return;
		// Snapshot attributes before Reflect.construct and defer adding to
		// upgradedElements until construction finishes so attributeChangedCallback
		// does not double-fire during _autoReflect/constructor execution (§4.13.4).
		const observed = customElementObserved.get(el.localName);
		let initialAttrs: [string, string][] | null = null;
		if (observed && observed.size > 0) {
			initialAttrs = new Array<[string, string]>(el._attrMap.size);
			let i = 0;
			for (const entry of el._attrMap) initialAttrs[i++] = entry;
		}
		upgradingElements.add(el);
		try {
			Object.setPrototypeOf(el, ctor.prototype);
			pendingCustomElementStack.push(el);
			try {
				const constructed = Reflect.construct(ctor, [], ctor) as unknown;
				if (
					constructed &&
					constructed !== el &&
					typeof constructed === 'object'
				) {
					for (const key of Reflect.ownKeys(constructed)) {
						const desc = Object.getOwnPropertyDescriptor(constructed, key);
						if (desc && !(key in el)) {
							Object.defineProperty(el, key, desc);
						}
					}
				}
			} finally {
				const idx = pendingCustomElementStack.lastIndexOf(el);
				if (idx !== -1) {
					pendingCustomElementStack.splice(idx, 1);
				}
			}
			el.ownerDocument?._notifyCustomElementDefined(el);
			const customEl = el as CustomElementInstance;
			if (
				initialAttrs &&
				observed &&
				typeof customEl.attributeChangedCallback === 'function'
			) {
				for (let i = 0; i < initialAttrs.length; i++) {
					const attr = initialAttrs[i];
					const attrName = attr[0];
					if (observed.has(attrName)) {
						customEl.attributeChangedCallback.call(el, attrName, null, attr[1]);
					}
				}
			}
			upgradedElements.add(el);
			if (
				invokeConnected &&
				el.isConnected &&
				!connectedCustomElements.has(el)
			) {
				connectedCustomElements.add(el);
				if (typeof customEl.connectedCallback === 'function') {
					customEl.connectedCallback.call(el);
				}
			}
		} catch (err) {
			upgradedElements.add(el);
			if (customElementUpgradeErrorCount < 10) {
				customElementUpgradeErrorCount++;
				console.warn(
					`[vdom] Failed to upgrade custom element <${el.localName}>:`,
					err,
					(err as Error | null)?.stack || '',
				);
			}
		} finally {
			upgradingElements.delete(el);
		}
	};

	let pendingCustomElementsBuilt = false;
	const pendingCustomElementsByTag = new Map<string, Set<VirtualElement>>();

	const trackPendingCustomElement = (el: VirtualElement): void => {
		const tag = el.localName;
		if (
			!tag.includes('-') ||
			upgradedElements.has(el) ||
			customElementDefs.has(tag)
		) {
			return;
		}
		let set = pendingCustomElementsByTag.get(tag);
		if (!set) {
			set = new Set<VirtualElement>();
			pendingCustomElementsByTag.set(tag, set);
		}
		set.add(el);
	};

	const untrackPendingCustomElement = (el: VirtualElement): void => {
		const set = pendingCustomElementsByTag.get(el.localName);
		if (set) {
			set.delete(el);
			if (set.size === 0) pendingCustomElementsByTag.delete(el.localName);
		}
	};

	const indexPendingSubtree = (root: VirtualNode): void => {
		if (root instanceof VirtualElement) {
			trackPendingCustomElement(root);
			const sr = root._vdomShadowRoot;
			if (sr) {
				const sc = sr._childNodes;
				for (let i = 0; i < sc.length; i++) {
					indexPendingSubtree(sc[i]);
				}
			}
		}
		const children = root._childNodes;
		for (let i = 0; i < children.length; i++) {
			indexPendingSubtree(children[i]);
		}
	};

	const ensurePendingCustomElementsIndex = (): void => {
		if (pendingCustomElementsBuilt) return;
		pendingCustomElementsBuilt = true;
		indexPendingSubtree(doc);
	};

	const upgradeTree = (root: VirtualNode, onlyTag?: string): void => {
		if (root instanceof VirtualElement) {
			if (!onlyTag || root.localName === onlyTag) {
				upgradeElement(root, true);
			}
			if (root._vdomShadowRoot && root._vdomShadowRoot._childNodes.length > 0) {
				const shadowChildren = root._vdomShadowRoot._childNodes.slice();
				for (let i = 0; i < shadowChildren.length; i++) {
					upgradeTree(shadowChildren[i], onlyTag);
				}
			}
		}
		if (root._childNodes.length > 0) {
			const children = root._childNodes.slice();
			for (let i = 0; i < children.length; i++) {
				upgradeTree(children[i], onlyTag);
			}
		}
	};

	// --- Child IFrame Contexts & Frame Window Accessors ---
	const ALLOW_SAME_ORIGIN_RE = /(?:^|\s)allow-same-origin(?:\s|$)/i;
	const iframePolicyCache = new WeakMap<
		VirtualElement,
		{
			sandboxKey: string | null;
			srcKey: string | null;
			srcdocKey: string | null;
			docUrl: string;
			docOrigin: string;
			policy: {
				hasSrcdoc: boolean;
				srcdoc: string;
				rawSrc: string;
				effectiveUrl: string;
				effectiveOrigin: string;
				sameOrigin: boolean;
			};
		}
	>();
	const computeIFramePolicy = (el: VirtualElement) => {
		const sandboxKey = el.getAttribute('sandbox');
		const srcKey = el.getAttribute('src');
		const srcdocKey = el.getAttribute('srcdoc');
		const cached = iframePolicyCache.get(el);
		if (
			cached &&
			cached.sandboxKey === sandboxKey &&
			cached.srcKey === srcKey &&
			cached.srcdocKey === srcdocKey &&
			cached.docUrl === currentUrl &&
			cached.docOrigin === currentOrigin
		) {
			return cached.policy;
		}
		const allowSameOrigin =
			sandboxKey === null || ALLOW_SAME_ORIGIN_RE.test(sandboxKey);
		const hasSrcdoc = srcdocKey !== null;
		const rawSrc = srcKey ? srcKey.trim() : '';
		let isBlankOrSrcdoc = hasSrcdoc || !rawSrc;
		if (!isBlankOrSrcdoc && rawSrc.length >= 11) {
			const c0 = rawSrc.charCodeAt(0) | 32;
			if (c0 === 97 || c0 === 106) {
				if (
					rawSrc === 'about:blank' ||
					rawSrc === 'about:srcdoc' ||
					rawSrc.startsWith('about:blank#') ||
					rawSrc.startsWith('about:blank?') ||
					rawSrc.startsWith('javascript:')
				) {
					isBlankOrSrcdoc = true;
				} else {
					const rawSrcLower = rawSrc.toLowerCase();
					isBlankOrSrcdoc =
						rawSrcLower === 'about:blank' ||
						rawSrcLower.startsWith('about:blank#') ||
						rawSrcLower.startsWith('about:blank?') ||
						rawSrcLower === 'about:srcdoc' ||
						rawSrcLower.startsWith('javascript:');
				}
			}
		}
		const parsed =
			!hasSrcdoc && rawSrc ? parseUrlSafe(rawSrc, currentUrl) : null;
		const effectiveUrl = hasSrcdoc
			? 'about:srcdoc'
			: parsed
				? parsed.href
				: 'about:blank';
		const effectiveOrigin = isBlankOrSrcdoc
			? allowSameOrigin
				? currentOrigin
				: 'null'
			: allowSameOrigin
				? (parsed && parsed.origin) || 'null'
				: 'null';
		const sameOrigin =
			allowSameOrigin &&
			(isBlankOrSrcdoc ||
				(currentOrigin !== 'null' &&
					effectiveOrigin !== 'null' &&
					effectiveOrigin === currentOrigin));
		const policy = {
			hasSrcdoc,
			srcdoc: hasSrcdoc ? srcdocKey : '',
			rawSrc,
			effectiveUrl,
			effectiveOrigin,
			sameOrigin,
		};
		iframePolicyCache.set(el, {
			sandboxKey,
			srcKey,
			srcdocKey,
			docUrl: currentUrl,
			docOrigin: currentOrigin,
			policy,
		});
		return policy;
	};

	const getConnectedIframes = (): VirtualElement[] => {
		const connected: VirtualElement[] = [];
		const visit = (node: VirtualNode): void => {
			if (node instanceof VirtualElement) {
				if (node.localName === 'iframe' && node.isConnected) {
					connected.push(node);
				}
				if (node._vdomShadowRoot) {
					visit(node._vdomShadowRoot);
				}
			}
			const children = node._childNodes;
			for (let i = 0; i < children.length; i++) {
				visit(children[i]);
			}
		};
		visit(doc);
		return connected;
	};

	const ensureIFrameRecord = (el: VirtualElement): ChildIFrameRecord | null => {
		if (!el.isConnected || disposed) return null;
		let record = childIFrames.get(el);
		if (record && !record.closed) {
			return record;
		}
		const initialPolicy = computeIFramePolicy(el);

		const ensureChildBridge = (): {
			handle: WorkerDomBridgeHandle;
			target: Record<string, unknown>;
		} => {
			if (record && record.childHandle && record.childTarget) {
				return { handle: record.childHandle, target: record.childTarget };
			}
			const policy = computeIFramePolicy(el);
			const childTarget: Record<string, unknown> = {};
			const builtinGlobalNames = [
				'Object',
				'Function',
				'Array',
				'String',
				'Number',
				'Boolean',
				'Symbol',
				'BigInt',
				'Math',
				'Date',
				'RegExp',
				'Error',
				'TypeError',
				'RangeError',
				'SyntaxError',
				'ReferenceError',
				'URIError',
				'EvalError',
				'AggregateError',
				'Promise',
				'Proxy',
				'Reflect',
				'JSON',
				'Intl',
				'Map',
				'Set',
				'WeakMap',
				'WeakSet',
				'ArrayBuffer',
				'DataView',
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
				'WebAssembly',
				'eval',
				'isNaN',
				'isFinite',
				'parseInt',
				'parseFloat',
				'decodeURI',
				'decodeURIComponent',
				'encodeURI',
				'encodeURIComponent',
				'escape',
				'unescape',
				'Infinity',
				'NaN',
				'undefined',
			] as const;
			for (const gName of builtinGlobalNames) {
				if (gName in target) {
					childTarget[gName] = target[gName];
				} else if (gName in globalThis) {
					childTarget[gName] = (
						globalThis as unknown as Record<string, unknown>
					)[gName];
				}
			}
			const childDoc = new VirtualDocument({ url: policy.effectiveUrl });
			if (policy.sameOrigin) {
				childDoc._inertParentDoc = doc;
			}
			if (policy.hasSrcdoc) {
				childDoc.parseHTML(policy.srcdoc);
			} else {
				childDoc.parseHTML(
					'<!doctype html><html><head></head><body></body></html>',
				);
			}
			const childStyle = new ScopedStyleEngine(
				`iframe-${el.nodeId}-${BRIDGE_ID_NONCE}${(++bridgeIdSeq).toString(36)}`,
			);
			const parseFrameDim = (
				styleProp: string,
				attrName: string,
				fallback: number,
			): number => {
				const rawStyle = el.style.getPropertyValue(styleProp).trim();
				if (rawStyle && rawStyle.length >= 3) {
					const sLen = rawStyle.length;
					if (
						(rawStyle.charCodeAt(sLen - 2) | 32) === 112 &&
						(rawStyle.charCodeAt(sLen - 1) | 32) === 120
					) {
						const end = sLen - 2;
						let si = 0;
						let digits = 0;
						while (si < end) {
							const c = rawStyle.charCodeAt(si);
							if (c >= 48 && c <= 57) {
								digits++;
								si++;
							} else {
								break;
							}
						}
						if (digits > 0 && si < end && rawStyle.charCodeAt(si) === 46) {
							si++;
							let frac = 0;
							while (si < end) {
								const c = rawStyle.charCodeAt(si);
								if (c >= 48 && c <= 57) {
									frac++;
									si++;
								} else {
									break;
								}
							}
							if (frac === 0) si = -1;
						}
						if (digits > 0 && si === end) {
							const n = Math.round(Number(rawStyle.slice(0, end)));
							if (Number.isFinite(n) && n >= 0) return n;
						}
					}
				}
				const rawAttr = (el.getAttribute(attrName) ?? '').trim();
				if (rawAttr) {
					const rLen = rawAttr.length;
					const numAttr =
						rLen >= 2 &&
						(rawAttr.charCodeAt(rLen - 2) === 112 ||
							rawAttr.charCodeAt(rLen - 2) === 80) &&
						(rawAttr.charCodeAt(rLen - 1) === 120 ||
							rawAttr.charCodeAt(rLen - 1) === 88)
							? rawAttr.slice(0, -2)
							: rawAttr;
					const n = Math.round(Number(numAttr));
					if (Number.isFinite(n) && n >= 0) return n;
				}
				const rect = el.getBoundingClientRect();
				const rectVal = attrName === 'width' ? rect.width : rect.height;
				if (Number.isFinite(rectVal) && rectVal > 0) return Math.round(rectVal);
				return fallback;
			};
			const childWidth = parseFrameDim('width', 'width', 300);
			const childHeight = parseFrameDim('height', 'height', 150);
			const childAncestorOrigins =
				currentOrigin && currentOrigin !== 'null'
					? [currentOrigin, ...ancestorOriginList]
					: [...ancestorOriginList];
			const childBridgeOptions: WorkerDomBridgeOptions = {
				doc: childDoc,
				styleEngine: childStyle,
				url: policy.effectiveUrl,
				origin: policy.effectiveOrigin,
				cookieJar: policy.sameOrigin ? cookieJar : undefined,
				onCookieChange: policy.sameOrigin
					? (cookieStr, rawCookie) => {
							if (rawCookie) {
								if (hasPriorCookie && priorDoc) {
									try {
										priorDoc.cookie = rawCookie;
									} catch {
										// Ignore if prior document cookie setter fails.
									}
								} else {
									parseCookieAssignment(fallbackCookies, rawCookie);
								}
							}
							options.onCookieChange?.(getCookie() || cookieStr, rawCookie);
						}
					: undefined,
				windowName: el.getAttribute('name') ?? '',
				referrer: currentUrl,
				ancestorOrigins: childAncestorOrigins,
				innerWidth: childWidth,
				innerHeight: childHeight,
				fetchFn: options.fetchFn,
				binaryFetchFn: options.binaryFetchFn,
				wsBridge: options.wsBridge,
				onOpen: options.onOpen,
				onDialog: options.onDialog,
				createChildRealm: options.createChildRealm,
				parent: windowProxy,
				top: topWindowProxy,
				frameElement: el,
				getDefaultView: () => childProxy,
				userAgent: options.userAgent,
				language: options.language,
				languages: options.languages,
				platform: options.platform,
				hardwareConcurrency: options.hardwareConcurrency,
				deviceMemory: options.deviceMemory,
				maxTouchPoints: options.maxTouchPoints,
				devicePixelRatio: options.devicePixelRatio,
				colorScheme: options.colorScheme,
				screen: options.screen ?? {
					width: viewportWidth,
					height: viewportHeight,
					availWidth: viewportWidth,
					availHeight: viewportHeight,
					colorDepth: 24,
					pixelDepth: 24,
				},
				onNavigate: (nextUrl) => {
					el.setAttribute('src', nextUrl);
				},
				onDocumentWriteClose: options.onChildFrameDocumentWrite
					? (html) => {
							if (record) record.delegatedToChildWorker = true;
							options.onChildFrameDocumentWrite?.(el.nodeId, html);
						}
					: undefined,
				onClose: () => {
					if (record) record.closed = true;
				},
			};
			const childHandle = installWorkerDomGlobals(
				childTarget,
				childBridgeOptions,
			);
			const childLex: Record<string, unknown> = Object.create(null);
			const resolveChildThis = (v: unknown): unknown =>
				v === undefined || v === null || v === globalThis ? childProxy : v;
			const childEval = markNative(
				function evalFn(code: unknown): unknown {
					let source: string;
					if (typeof code === 'string') {
						source = code;
					} else if (
						code instanceof BridgeTrustedScript ||
						(code !== null &&
							typeof code === 'object' &&
							Object.prototype.toString.call(code) === '[object TrustedScript]')
					) {
						source = String(code);
					} else {
						return code;
					}
					const lowered = lowerCompartmentScript(source, { allowSloppy: true });
					if (lowered.prelowered) {
						const runner = new Function(
							'__vdom_env__',
							'__vdom_this__',
							'__vdom_lex__',
							lowered.code,
						) as (
							env: Record<string, unknown>,
							thisFn: (v: unknown) => unknown,
							lex: Record<string, unknown>,
						) => unknown;
						return runner.call(
							childProxy,
							childTarget,
							resolveChildThis,
							childLex,
						);
					}
					const withProxy = new Proxy(childTarget, {
						has(t, k) {
							if (k === 'eval') return false;
							return Reflect.has(t, k);
						},
					});
					const fallback = new Function(
						'__vdom_env__',
						'__vdom_code__',
						'with (__vdom_env__) { return eval(__vdom_code__); }',
					) as (env: Record<string, unknown>, src: string) => unknown;
					return fallback.call(childProxy, withProxy, source);
				},
				'eval',
				1,
			);
			const childFunction = markNative(
				function FunctionCtor(...args: unknown[]): unknown {
					const body = args.length > 0 ? String(args[args.length - 1]) : '';
					let params = '';
					if (args.length > 1) {
						params = String(args[0]);
						for (let i = 1; i < args.length - 1; i++) {
							params += `,${String(args[i])}`;
						}
					}
					return childEval(`(function anonymous(${params}\n) {\n${body}\n})`);
				},
				'Function',
				1,
			);
			const parentFunctionCtor =
				typeof target.Function === 'function'
					? (target.Function as FunctionConstructor)
					: Function;
			try {
				Object.defineProperty(childFunction, 'prototype', {
					value: parentFunctionCtor.prototype,
					writable: false,
					enumerable: false,
					configurable: false,
				});
			} catch {
				// Ignore if prototype cannot be redefined.
			}
			childTarget.eval = childEval;
			childTarget.Function = childFunction;
			if (record) {
				record.childHandle = childHandle;
				record.childTarget = childTarget;
				record.childRealm = null;
			}
			return { handle: childHandle, target: childTarget };
		};

		let detachedTarget: Record<string, unknown> | null = null;
		const childProxy = createRestrictedWindowProxy({
			getCallerOrigin: () => currentOrigin,
			getTargetOrigin: () => computeIFramePolicy(el).effectiveOrigin,
			isSameOrigin: () =>
				computeIFramePolicy(el).sameOrigin &&
				((!record?.closed && el.isConnected) || detachedTarget !== null),
			getSameOriginWindow: () => {
				if (!computeIFramePolicy(el).sameOrigin) return null;
				if (!el.isConnected || record?.closed) {
					return detachedTarget ?? record?.childTarget ?? null;
				}
				return ensureChildBridge().target;
			},
			getParent: () => windowProxy,
			getTop: () => topWindowProxy,
			getOpener: () => null,
			getLength: () => {
				const h = record?.childHandle;
				if (!h) return 0;
				return h.document.getElementsByTagName('iframe').length;
			},
			isClosed: () => Boolean(record?.closed) || !el.isConnected,
			navigateFn: (nextUrl) => {
				el.setAttribute('src', parseUrlSafe(nextUrl, currentUrl).href);
			},
			closeFn: () => {
				if (record) record.closed = true;
			},
			postMessageFn: (message, targetOriginOrOptions, transfer) => {
				const policy = computeIFramePolicy(el);
				const hasLocalBridge = Boolean(record?.childHandle);
				if (
					(!hasLocalBridge || Boolean(record?.delegatedToChildWorker)) &&
					options.onIFramePostMessage &&
					el.nodeId > 0 &&
					options.onIFramePostMessage(
						el.nodeId,
						message,
						targetOriginOrOptions,
						transfer,
					)
				) {
					return;
				}
				const targetOriginArg =
					typeof targetOriginOrOptions === 'string'
						? targetOriginOrOptions
						: (targetOriginOrOptions?.targetOrigin ?? '*');
				const transferList = Array.isArray(transfer)
					? transfer
					: targetOriginOrOptions &&
						  typeof targetOriginOrOptions === 'object' &&
						  Array.isArray(targetOriginOrOptions.transfer)
						? targetOriginOrOptions.transfer
						: [];
				if (
					typeof targetOriginArg !== 'string' ||
					targetOriginArg.length === 0
				) {
					throw new DOMException(
						`Failed to execute 'postMessage': Invalid target origin '${String(targetOriginArg)}'.`,
						'SyntaxError',
					);
				}
				// Cross-origin iframes run in a separate child worker (never via an
				// in-process same-origin child bridge). If the child worker has not
				// finished mounting yet (onIFramePostMessage returned false), do not
				// fabricate a bogus in-process cross-origin bridge.
				if (!policy.sameOrigin && !hasLocalBridge) {
					return;
				}
				const resolvedTarget =
					targetOriginArg === '/'
						? currentOrigin
						: targetOriginArg === '*'
							? '*'
							: parseUrlSafe(targetOriginArg).origin;
				if (
					resolvedTarget !== '*' &&
					(resolvedTarget === 'null' ||
						policy.effectiveOrigin === 'null' ||
						resolvedTarget !== policy.effectiveOrigin)
				) {
					return;
				}
				const cloned = safeClone(message);
				const ports = extractTransferredPorts(transferList);
				const { handle } = ensureChildBridge();
				queueMicrotask(() => {
					if (!disposed && !record?.closed && el.isConnected) {
						handle.dispatchMessage(cloned, currentOrigin, windowProxy, ports);
					}
				});
			},
		});

		record = {
			element: el,
			windowProxy: childProxy,
			childHandle: null,
			childTarget: null,
			childRealm: null,
			lastSrc: initialPolicy.rawSrc,
			lastSrcdoc: initialPolicy.srcdoc,
			delegatedToChildWorker: false,
			closed: false,
			dispose: () => {
				if (record) {
					record.closed = true;
					if (record.childTarget) {
						detachedTarget = record.childTarget;
					}
					try {
						record.childHandle?.dispose();
					} catch {
						// Ignore child handle dispose errors.
					}
					record.childHandle = null;
					record.childTarget = null;
					try {
						record.childRealm?.dispose();
					} catch {
						// Ignore child realm dispose errors.
					}
					record.childRealm = null;
				}
			},
		};
		childIFrames.set(el, record);
		return record;
	};

	const getIFrameContentWindow = (el: VirtualElement): unknown => {
		const record = ensureIFrameRecord(el);
		if (record && el.isConnected && !record.closed && !record.childTarget) {
			if (computeIFramePolicy(el).sameOrigin) {
				const win = record.windowProxy as { document?: unknown };
				void win.document;
			}
		}
		return record ? record.windowProxy : null;
	};

	const getIFrameContentDocument = (
		el: VirtualElement,
	): VirtualDocument | null => {
		const record = ensureIFrameRecord(el);
		if (!record) return null;
		const policy = computeIFramePolicy(el);
		if (!policy.sameOrigin) return null;
		const win = record.windowProxy as { document?: VirtualDocument };
		return win.document ?? null;
	};

	const resetIFrameBridgeOnNavigate = (el: VirtualElement): void => {
		const record = childIFrames.get(el);
		if (!record) return;
		if (record.childHandle) {
			try {
				record.childHandle.dispose();
			} catch {
				// Ignore child handle dispose errors.
			}
			record.childHandle = null;
			record.childTarget = null;
		}
		if (record.childRealm) {
			try {
				record.childRealm.dispose();
			} catch {
				// Ignore child realm dispose errors.
			}
			record.childRealm = null;
		}
	};

	const syncFrameWindowSlots = (): void => {
		for (const oldKey of ownedFrameWindowKeys) {
			try {
				Reflect.deleteProperty(target, oldKey);
			} catch {
				// Ignore non-configurable frame keys.
			}
		}
		ownedFrameWindowKeys.clear();
		const connected = getConnectedIframes();
		for (let i = 0; i < connected.length; i++) {
			const frameEl = connected[i];
			const idxKey = String(i);
			ownedFrameWindowKeys.add(idxKey);
			defineAccessor(target, idxKey, () => getIFrameContentWindow(frameEl));
			const frameName = (frameEl.getAttribute('name') ?? '').trim();
			if (
				frameName &&
				!(frameName in target) &&
				!ownedFrameWindowKeys.has(frameName)
			) {
				ownedFrameWindowKeys.add(frameName);
				defineAccessor(target, frameName, () =>
					getIFrameContentWindow(frameEl),
				);
			}
		}
	};

	setDocumentIFrameResolver(doc, (iframeEl: VirtualHTMLIFrameElement) => ({
		getContentDocument: () => getIFrameContentDocument(iframeEl),
		getContentWindow: () => getIFrameContentWindow(iframeEl),
	}));

	doc.setCustomElementHooks({
		onConnected(el: VirtualElement): void {
			if (el.localName === 'iframe') {
				syncFrameWindowSlots();
			}
			if (!upgradedElements.has(el)) {
				if (customElementDefs.has(el.localName)) {
					upgradeElement(el, true);
				} else if (pendingCustomElementsBuilt && el.localName.includes('-')) {
					trackPendingCustomElement(el);
				}
				return;
			}
			if (connectedCustomElements.has(el)) return;
			connectedCustomElements.add(el);
			const cb = (el as CustomElementInstance).connectedCallback;
			if (typeof cb === 'function') {
				cb.call(el);
			}
		},
		onDisconnected(el: VirtualElement): void {
			if (el.localName === 'iframe') {
				const rec = childIFrames.get(el);
				if (rec) {
					rec.dispose();
					childIFrames.delete(el);
				}
				syncFrameWindowSlots();
			}
			if (!upgradedElements.has(el)) {
				if (pendingCustomElementsBuilt && el.localName.includes('-')) {
					untrackPendingCustomElement(el);
				}
				return;
			}
			if (!connectedCustomElements.has(el)) return;
			connectedCustomElements.delete(el);
			const cb = (el as CustomElementInstance).disconnectedCallback;
			if (typeof cb === 'function') {
				cb.call(el);
			}
		},
		onAttributeChanged(
			el: VirtualElement,
			name: string,
			oldValue: string | null,
			newValue: string | null,
		): void {
			if (el.localName === 'iframe') {
				const nameLen = name.length;
				if (nameLen === 2 || nameLen === 3 || nameLen === 4 || nameLen === 6) {
					if (name === 'name' || name === 'id') {
						syncFrameWindowSlots();
					} else if (name === 'src' || name === 'srcdoc') {
						resetIFrameBridgeOnNavigate(el);
					} else {
						const attrLower = name.toLowerCase();
						if (attrLower === 'name' || attrLower === 'id') {
							syncFrameWindowSlots();
						} else if (attrLower === 'src' || attrLower === 'srcdoc') {
							resetIFrameBridgeOnNavigate(el);
						}
					}
				}
			} else if (
				!syncingCanvasAttr &&
				el.localName === 'canvas' &&
				(name === 'width' || name === 'height')
			) {
				syncCanvasBackingDimension(el, name, newValue);
			}
			if (!upgradedElements.has(el)) return;
			const observed = customElementObserved.get(el.localName);
			if (!observed || !observed.has(name)) return;
			const cb = (el as CustomElementInstance).attributeChangedCallback;
			if (typeof cb === 'function') {
				cb.call(el, name, oldValue, newValue);
			}
		},
	});

	const customElementsRegistry = {
		define(
			name: string,
			ctor: CustomElementConstructorLike,
			_options?: { extends?: string },
		): void {
			const lower = String(name);
			if (!isValidCustomElementName(lower)) {
				throw createBridgeDOMException(
					`Invalid custom element name "${name}"`,
					'SyntaxError',
				);
			}
			if (customElementDefs.has(lower)) {
				throw createBridgeDOMException(
					`Custom element "${lower}" is already defined`,
					'NotSupportedError',
				);
			}
			if (typeof ctor !== 'function') {
				throw new TypeError(
					`Custom element "${lower}" constructor must be a function (got ${typeof ctor})`,
				);
			}
			const rawObserved = ctor.observedAttributes as
				Iterable<unknown> | undefined;
			const observed = new Set<string>();
			if (rawObserved && typeof rawObserved[Symbol.iterator] === 'function') {
				if (Array.isArray(rawObserved)) {
					for (let i = 0; i < rawObserved.length; i++) {
						observed.add(String(rawObserved[i]).toLowerCase());
					}
				} else {
					for (const a of rawObserved) {
						observed.add(String(a).toLowerCase());
					}
				}
			}
			ensurePendingCustomElementsIndex();
			customElementDefs.set(lower, ctor);
			customElementObserved.set(lower, observed);
			customElementTagByCtor.set(ctor, lower);
			const pending = pendingCustomElementsByTag.get(lower);
			if (pending && pending.size > 0) {
				pendingCustomElementsByTag.delete(lower);
				const gcHint = (
					globalThis as unknown as {
						__rw_request_gc?: (mb: number) => number;
					}
				).__rw_request_gc;
				let i = 0;
				for (const el of pending) {
					if (el.isConnected && !upgradedElements.has(el)) {
						upgradeElement(el, true);
					}
					if ((i & 31) === 31 && typeof gcHint === 'function') {
						gcHint(144);
					}
					i++;
				}
				if (i >= 16 && typeof gcHint === 'function') {
					gcHint(144);
				}
			}
			const waiters = customElementWaiters.get(lower);
			if (waiters) {
				customElementWaiters.delete(lower);
				for (const resolve of waiters) {
					resolve(ctor);
				}
			}
		},
		get(name: string): CustomElementConstructorLike | undefined {
			return customElementDefs.get(String(name));
		},
		whenDefined(name: string): Promise<CustomElementConstructorLike> {
			const lower = String(name);
			const existing = customElementDefs.get(lower);
			if (existing) return Promise.resolve(existing);
			return new Promise<CustomElementConstructorLike>((resolve) => {
				let list = customElementWaiters.get(lower);
				if (!list) {
					list = [];
					customElementWaiters.set(lower, list);
				}
				list.push(resolve);
			});
		},
		upgrade(root: VirtualNode): void {
			if (root && typeof root === 'object' && 'childNodes' in root) {
				upgradeTree(root);
			}
		},
	};

	// --- Document Proxy ---
	const createElementWithUpgrade = (
		tagName: string,
		namespaceURI?: string | null,
	): VirtualElement => {
		return namespaceURI !== undefined
			? VirtualDocument.prototype.createElementNS.call(
					doc,
					namespaceURI,
					tagName,
				)
			: VirtualDocument.prototype.createElement.call(doc, tagName);
	};

	const writtenHtmlBuffer: string[] = [];
	let writeFlushScheduled = false;
	let writeFlushGen = 0;
	let emittedWriteSinceOpen = false;

	const emitDocumentWriteClose = (fromClose: boolean): void => {
		if (disposed || !options.onDocumentWriteClose) {
			writtenHtmlBuffer.length = 0;
			return;
		}
		let html = '';
		if (writtenHtmlBuffer.length > 0) {
			html = writtenHtmlBuffer.join('');
			writtenHtmlBuffer.length = 0;
		} else if (fromClose && !emittedWriteSinceOpen) {
			const hasHeadContent = (doc.head?.childNodes.length ?? 0) > 0;
			const hasBodyContent = (doc.body?.childNodes.length ?? 0) > 0;
			if (hasHeadContent || hasBodyContent) {
				html = doc.documentElement?.outerHTML ?? '';
			}
		}
		if (!html) return;
		emittedWriteSinceOpen = true;
		options.onDocumentWriteClose(html);
	};

	const scheduleDocumentWriteFlush = (): void => {
		if (disposed || !options.onDocumentWriteClose || writeFlushScheduled) {
			return;
		}
		writeFlushScheduled = true;
		const gen = ++writeFlushGen;
		queueMicrotask(() => {
			if (disposed || gen !== writeFlushGen) return;
			writeFlushScheduled = false;
			if (writtenHtmlBuffer.length > 0) {
				emitDocumentWriteClose(false);
			}
		});
	};

	const writeHtml = (html: string): void => {
		const raw = String(html ?? '');
		if (options.onDocumentWriteClose) {
			writtenHtmlBuffer.push(raw);
			scheduleDocumentWriteFlush();
			if (raw.length > 512 * 1024) {
				return;
			}
		}
		const fragment = parseHTMLFragment(raw, doc);
		let htmlChild: VirtualElement | null = null;
		for (let i = 0; i < fragment.childNodes.length; i++) {
			const c = fragment.childNodes[i];
			if (c instanceof VirtualElement && c.localName === 'html') {
				htmlChild = c;
				break;
			}
		}
		if (htmlChild) {
			const headChild = htmlChild.querySelector('head');
			const targetHead = doc.head ?? doc.documentElement ?? doc;
			if (headChild) {
				if (targetHead instanceof VirtualElement) {
					for (const [k, v] of headChild._attrMap) {
						targetHead.setAttribute(k, v);
					}
				}
				while (headChild.firstChild) {
					targetHead.appendChild(headChild.firstChild);
				}
			}
			const bodyChild = htmlChild.querySelector('body');
			const targetBody = doc.body ?? doc.documentElement ?? doc;
			if (bodyChild) {
				if (targetBody instanceof VirtualElement) {
					for (const [k, v] of bodyChild._attrMap) {
						targetBody.setAttribute(k, v);
					}
				}
				while (bodyChild.firstChild) {
					targetBody.appendChild(bodyChild.firstChild);
				}
			} else {
				while (htmlChild.firstChild) {
					const next = htmlChild.firstChild;
					if (next === headChild) {
						htmlChild.removeChild(next);
						continue;
					}
					targetBody.appendChild(next);
				}
			}
			return;
		}
		const targetParent = doc.body ?? doc.documentElement ?? doc;
		targetParent.appendChild(fragment);
	};

	const openDocument = (): unknown => {
		writtenHtmlBuffer.length = 0;
		writeFlushScheduled = false;
		writeFlushGen += 1;
		emittedWriteSinceOpen = false;
		while (doc.firstChild) {
			doc.removeChild(doc.firstChild);
		}
		const htmlEl = doc.createElement('html');
		const headEl = doc.createElement('head');
		const bodyEl = doc.createElement('body');
		htmlEl.appendChild(headEl);
		htmlEl.appendChild(bodyEl);
		doc.appendChild(htmlEl);
		doc.readyState = 'loading';
		return documentProxy;
	};

	const closeDocument = (): void => {
		doc.readyState = 'complete';
		writeFlushScheduled = false;
		writeFlushGen += 1;
		emitDocumentWriteClose(true);
	};

	let enhanceSubDocument:
		((subDoc: VirtualDocument) => VirtualDocument) | null = null;
	const domImplementation = {
		createHTMLDocument(title?: string): VirtualDocument {
			const created = new VirtualDocument({ url: 'about:blank' });
			created._inertParentDoc = doc;
			enhanceSubDocument?.(created);
			const htmlEl = created.createElement('html');
			const headEl = created.createElement('head');
			const bodyEl = created.createElement('body');
			if (title !== undefined) {
				const titleEl = created.createElement('title');
				titleEl.textContent = String(title);
				headEl.appendChild(titleEl);
			}
			htmlEl.appendChild(headEl);
			htmlEl.appendChild(bodyEl);
			created.appendChild(htmlEl);
			return created;
		},
		createDocument(
			namespaceURI: string | null,
			qualifiedName?: string | null,
			_doctype?: unknown,
		): VirtualDocument {
			const created = new VirtualDocument({ url: 'about:blank' });
			created._inertParentDoc = doc;
			enhanceSubDocument?.(created);
			if (qualifiedName) {
				const ns =
					namespaceURI === null ||
					namespaceURI === undefined ||
					namespaceURI === ''
						? null
						: String(namespaceURI);
				created.appendChild(created.createElementNS(ns, String(qualifiedName)));
			}
			return created;
		},
		createDocumentType(name: string, publicId = '', systemId = '') {
			return {
				nodeType: 10,
				nodeName: String(name),
				name: String(name),
				publicId: String(publicId),
				systemId: String(systemId),
			};
		},
		hasFeature(): boolean {
			return true;
		},
	};
	markNativeObject(domImplementation, 'DOMImplementation');

	const createLegacyEvent = (eventInterface: string): VirtualEvent => {
		const lower = String(eventInterface).toLowerCase();
		const ev =
			lower === 'customevent'
				? new VirtualCustomEvent('')
				: new VirtualEvent('');
		const mutable = ev as unknown as Record<string, unknown>;
		mutable.initEvent = (type: string, bubbles = false, cancelable = false) => {
			mutable.type = String(type);
			mutable.bubbles = Boolean(bubbles);
			mutable.cancelable = Boolean(cancelable);
		};
		if (lower === 'customevent') {
			mutable.initCustomEvent = (
				type: string,
				bubbles = false,
				cancelable = false,
				detail: unknown = null,
			) => {
				mutable.type = String(type);
				mutable.bubbles = Boolean(bubbles);
				mutable.cancelable = Boolean(cancelable);
				mutable.detail = detail;
			};
		}
		return ev;
	};

	let documentSelection: VirtualSelection | null = null;
	const getSelection = (): VirtualSelection => {
		if (!documentSelection) {
			documentSelection = new VirtualSelection(doc);
		}
		return documentSelection;
	};

	const evaluateDocumentXPath = (
		expression: string,
		contextNode?: VirtualNode | null,
		_resolver?: unknown,
		type: number = VirtualXPathResult.ANY_TYPE,
		_result?: unknown,
	): VirtualXPathResult => {
		const rawCtx = contextNode ?? doc;
		const actualCtx = rawCtx === (documentProxy as unknown) ? doc : rawCtx;
		const evaluated = evaluateXPathExpression(
			expression,
			actualCtx,
			doc,
			Number(type) || 0,
		);
		const XPathCtor = target.XPathResult as
			| (new (
					resultType?: number,
					values?: {
						numberValue?: number;
						stringValue?: string;
						booleanValue?: boolean;
						nodes?: VirtualNode[];
					},
			  ) => VirtualXPathResult)
			| undefined;
		if (typeof XPathCtor === 'function' && XPathCtor !== VirtualXPathResult) {
			Object.setPrototypeOf(evaluated, XPathCtor.prototype);
		}
		return evaluated;
	};

	// --- PointerLock & Fullscreen integration ---
	doc._onRequestPointerLock = (el, opts) => {
		if (disposed) return Promise.resolve();
		if (options.mediaBridge) {
			const cmd: Record<string, unknown> = {
				op: 'pointer_lock',
				nodeId: el.nodeId,
			};
			if (opts !== undefined) cmd.options = opts;
			options.mediaBridge.sendMediaCommand(cmd);
			return Promise.resolve();
		}
		doc._pointerLockElement = el;
		doc.dispatchEvent(
			new VirtualEvent('pointerlockchange', {
				bubbles: false,
				cancelable: false,
			}),
		);
		return Promise.resolve();
	};
	doc._onExitPointerLock = () => {
		if (disposed) return;
		if (options.mediaBridge) {
			options.mediaBridge.sendMediaCommand({ op: 'pointer_unlock' });
			return;
		}
		if (doc._pointerLockElement !== null) {
			doc._pointerLockElement = null;
			doc.dispatchEvent(
				new VirtualEvent('pointerlockchange', {
					bubbles: false,
					cancelable: false,
				}),
			);
		}
	};
	doc._onSetPointerCapture = (el, pointerId) => {
		if (disposed) return;
		if (options.mediaBridge) {
			options.mediaBridge.sendMediaCommand({
				op: 'SET_POINTER_CAPTURE',
				nodeId: el.nodeId,
				pointerId,
			});
		}
		el.dispatchEvent(
			markVirtualEventTrusted(
				new VirtualPointerEvent('gotpointercapture', {
					bubbles: true,
					cancelable: false,
					composed: true,
					pointerId,
				}),
			),
		);
	};
	doc._onReleasePointerCapture = (el, pointerId) => {
		if (disposed) return;
		if (options.mediaBridge) {
			options.mediaBridge.sendMediaCommand({
				op: 'RELEASE_POINTER_CAPTURE',
				nodeId: el.nodeId,
				pointerId,
			});
		}
		el.dispatchEvent(
			markVirtualEventTrusted(
				new VirtualPointerEvent('lostpointercapture', {
					bubbles: true,
					cancelable: false,
					composed: true,
					pointerId,
				}),
			),
		);
	};
	doc._onRequestFullscreen = (el, opts) => {
		if (disposed) return Promise.resolve();
		if (options.mediaBridge) {
			const cmd: Record<string, unknown> = {
				op: 'fullscreen_enter',
				nodeId: el.nodeId,
			};
			if (opts !== undefined) cmd.options = opts;
			options.mediaBridge.sendMediaCommand(cmd);
			return Promise.resolve();
		}
		doc._fullscreenElement = el;
		el.dispatchEvent(
			new VirtualEvent('fullscreenchange', {
				bubbles: true,
				cancelable: false,
				composed: true,
			}),
		);
		return Promise.resolve();
	};
	doc._onExitFullscreen = () => {
		if (disposed) return Promise.resolve();
		if (options.mediaBridge) {
			options.mediaBridge.sendMediaCommand({ op: 'fullscreen_exit' });
			return Promise.resolve();
		}
		const prev = doc._fullscreenElement;
		if (prev !== null) {
			doc._fullscreenElement = null;
			prev.dispatchEvent(
				new VirtualEvent('fullscreenchange', {
					bubbles: true,
					cancelable: false,
					composed: true,
				}),
			);
		}
		return Promise.resolve();
	};
	doc._onScrollTo = (nodeId, left, top, behavior) => {
		if (disposed) return;
		if (options.mediaBridge) {
			options.onFlushMutations?.();
			const cmd: Record<string, unknown> = { op: 'scroll_to', nodeId };
			if (left !== undefined) cmd.left = left;
			if (top !== undefined) cmd.top = top;
			if (behavior !== undefined) cmd.behavior = behavior;
			options.mediaBridge.sendMediaCommand(cmd);
		}
	};
	doc._onScrollIntoView = (nodeId, arg) => {
		if (disposed) return;
		if (options.mediaBridge) {
			options.onFlushMutations?.();
			const cmd: Record<string, unknown> = {
				op: 'scroll_into_view',
				nodeId,
			};
			if (arg !== undefined) cmd.arg = arg;
			options.mediaBridge.sendMediaCommand(cmd);
		}
	};

	const handleForwardedEvent = (ev: Record<string, unknown>): boolean => {
		if (disposed || !ev || typeof ev !== 'object') return false;
		const type = typeof ev.type === 'string' ? ev.type : '';
		if (!type) return false;

		if (type === 'pointerlockchange') {
			const lockNodeId =
				'pointerLockNodeId' in ev
					? typeof ev.pointerLockNodeId === 'number'
						? ev.pointerLockNodeId
						: null
					: typeof ev.nodeId === 'number' && ev.nodeId > 0
						? ev.nodeId
						: null;
			const lockNode =
				lockNodeId !== null && lockNodeId > 0
					? doc.getNodeById(lockNodeId)
					: null;
			doc._pointerLockElement =
				lockNode instanceof VirtualElement ? lockNode : null;
			doc.dispatchEvent(
				markVirtualEventTrusted(
					new VirtualEvent('pointerlockchange', {
						bubbles: false,
						cancelable: false,
					}),
				),
			);
			return true;
		}
		if (type === 'pointerlockerror') {
			doc.dispatchEvent(
				markVirtualEventTrusted(
					new VirtualEvent('pointerlockerror', {
						bubbles: false,
						cancelable: false,
					}),
				),
			);
			return true;
		}
		if (type === 'fullscreenchange' || type === 'fullscreenerror') {
			const fsNodeId =
				'fullscreenNodeId' in ev
					? typeof ev.fullscreenNodeId === 'number'
						? ev.fullscreenNodeId
						: null
					: typeof ev.nodeId === 'number' && ev.nodeId > 0
						? ev.nodeId
						: null;
			const fsNode =
				fsNodeId !== null && fsNodeId > 0 ? doc.getNodeById(fsNodeId) : null;
			const resolvedFsEl = fsNode instanceof VirtualElement ? fsNode : null;
			const prevFsEl = doc._fullscreenElement;
			if (type === 'fullscreenchange') {
				doc._fullscreenElement = resolvedFsEl;
			}
			const dispatchTarget =
				type === 'fullscreenchange'
					? (resolvedFsEl ?? prevFsEl ?? doc)
					: (resolvedFsEl ?? doc);
			dispatchTarget.dispatchEvent(
				new VirtualEvent(type, {
					bubbles: true,
					cancelable: false,
					composed: true,
				}),
			);
			return true;
		}
		if (type === 'visibilitychange') {
			docVisibilityState = ev.hidden ? 'hidden' : 'visible';
			const visEv = new VirtualEvent('visibilitychange', {
				bubbles: true,
				cancelable: false,
			});
			doc.dispatchEvent(visEv);
			return true;
		}
		if (type === 'windowfocus') {
			docHasFocus = true;
			windowEvents.dispatchEvent(
				new VirtualEvent('focus', { bubbles: false, cancelable: false }),
			);
			return true;
		}
		if (type === 'windowblur') {
			docHasFocus = false;
			windowEvents.dispatchEvent(
				new VirtualEvent('blur', { bubbles: false, cancelable: false }),
			);
			return true;
		}

		const nodeId = typeof ev.nodeId === 'number' ? ev.nodeId : 0;
		const eventTarget = nodeId > 0 ? (doc.getNodeById(nodeId) ?? doc) : doc;
		const bubbles = typeof ev.bubbles === 'boolean' ? ev.bubbles : true;
		const cancelable =
			typeof ev.cancelable === 'boolean' ? ev.cancelable : true;
		const composed = typeof ev.composed === 'boolean' ? ev.composed : true;

		if (eventTarget instanceof VirtualElement) {
			if (typeof ev.value === 'string') {
				eventTarget._syncValueFromHost(ev.value);
			}
			const selTarget = eventTarget as unknown as {
				selectionStart?: number;
				selectionEnd?: number;
				setSelectionRange?: (start: number, end: number) => void;
			};
			if (
				typeof ev.selectionStart === 'number' &&
				typeof ev.selectionEnd === 'number' &&
				typeof selTarget.setSelectionRange === 'function'
			) {
				selTarget.setSelectionRange(ev.selectionStart, ev.selectionEnd);
			} else {
				if (typeof ev.selectionStart === 'number') {
					selTarget.selectionStart = ev.selectionStart;
				}
				if (typeof ev.selectionEnd === 'number') {
					selTarget.selectionEnd = ev.selectionEnd;
				}
			}
			if (typeof ev.checked === 'boolean') {
				if (ev.checked) {
					eventTarget.setAttribute('checked', '');
				} else {
					eventTarget.removeAttribute('checked');
				}
				(eventTarget as unknown as { checked?: boolean }).checked = ev.checked;
			}
			if (type === 'focus' || type === 'focusin') {
				doc._vdomActiveElement = eventTarget;
			} else if (
				(type === 'blur' || type === 'focusout') &&
				doc._vdomActiveElement === eventTarget
			) {
				doc._vdomActiveElement = null;
			}
		}

		if (type === 'wheel') {
			const wheelTarget =
				doc._pointerLockElement ??
				(nodeId > 0
					? (doc.getNodeById(nodeId) ?? doc.body ?? doc)
					: (doc.body ?? doc));
			const vEvent = new VirtualWheelEvent(type, {
				bubbles,
				cancelable,
				composed,
				view: windowProxy,
				clientX: typeof ev.clientX === 'number' ? ev.clientX : undefined,
				clientY: typeof ev.clientY === 'number' ? ev.clientY : undefined,
				screenX: typeof ev.screenX === 'number' ? ev.screenX : undefined,
				screenY: typeof ev.screenY === 'number' ? ev.screenY : undefined,
				pageX: typeof ev.pageX === 'number' ? ev.pageX : undefined,
				pageY: typeof ev.pageY === 'number' ? ev.pageY : undefined,
				movementX: typeof ev.movementX === 'number' ? ev.movementX : undefined,
				movementY: typeof ev.movementY === 'number' ? ev.movementY : undefined,
				button: typeof ev.button === 'number' ? ev.button : undefined,
				buttons: typeof ev.buttons === 'number' ? ev.buttons : undefined,
				which:
					typeof ev.which === 'number'
						? ev.which
						: typeof ev.button === 'number'
							? ev.button + 1
							: 0,
				ctrlKey: typeof ev.ctrlKey === 'boolean' ? ev.ctrlKey : undefined,
				shiftKey: typeof ev.shiftKey === 'boolean' ? ev.shiftKey : undefined,
				altKey: typeof ev.altKey === 'boolean' ? ev.altKey : undefined,
				metaKey: typeof ev.metaKey === 'boolean' ? ev.metaKey : undefined,
				deltaX: typeof ev.deltaX === 'number' ? ev.deltaX : 0,
				deltaY: typeof ev.deltaY === 'number' ? ev.deltaY : 0,
				deltaZ: typeof ev.deltaZ === 'number' ? ev.deltaZ : 0,
				deltaMode: typeof ev.deltaMode === 'number' ? ev.deltaMode : 0,
			});
			return wheelTarget.dispatchEvent(markVirtualEventTrusted(vEvent));
		}

		if (
			type === 'touchstart' ||
			type === 'touchmove' ||
			type === 'touchend' ||
			type === 'touchcancel'
		) {
			const touchTarget =
				nodeId > 0
					? (doc.getNodeById(nodeId) ?? doc.body ?? doc)
					: (doc.body ?? doc);
			const hydrateTouches = (list: unknown): unknown[] => {
				if (!Array.isArray(list)) return [];
				return list.map((item) => {
					if (!item || typeof item !== 'object') return item;
					const t = item as Record<string, unknown>;
					const tNodeId =
						typeof t.targetNodeId === 'number' && t.targetNodeId > 0
							? t.targetNodeId
							: -1;
					const resolvedTarget =
						tNodeId > 0
							? (doc.getNodeById(tNodeId) ?? touchTarget)
							: touchTarget;
					return {
						identifier: typeof t.identifier === 'number' ? t.identifier : 0,
						target: resolvedTarget,
						clientX: typeof t.clientX === 'number' ? t.clientX : 0,
						clientY: typeof t.clientY === 'number' ? t.clientY : 0,
						pageX: typeof t.pageX === 'number' ? t.pageX : 0,
						pageY: typeof t.pageY === 'number' ? t.pageY : 0,
						screenX: typeof t.screenX === 'number' ? t.screenX : 0,
						screenY: typeof t.screenY === 'number' ? t.screenY : 0,
						radiusX: typeof t.radiusX === 'number' ? t.radiusX : 0,
						radiusY: typeof t.radiusY === 'number' ? t.radiusY : 0,
						rotationAngle:
							typeof t.rotationAngle === 'number' ? t.rotationAngle : 0,
						force: typeof t.force === 'number' ? t.force : 0,
					};
				});
			};
			const vTouchEvent = new BridgeTouchEvent(type, {
				bubbles,
				cancelable,
				composed,
				view: windowProxy,
				touches: hydrateTouches(ev.touches),
				targetTouches: hydrateTouches(ev.targetTouches),
				changedTouches: hydrateTouches(ev.changedTouches),
				ctrlKey: typeof ev.ctrlKey === 'boolean' ? ev.ctrlKey : undefined,
				shiftKey: typeof ev.shiftKey === 'boolean' ? ev.shiftKey : undefined,
				altKey: typeof ev.altKey === 'boolean' ? ev.altKey : undefined,
				metaKey: typeof ev.metaKey === 'boolean' ? ev.metaKey : undefined,
			});
			return touchTarget.dispatchEvent(markVirtualEventTrusted(vTouchEvent));
		}

		const isPointer = isBridgePointerEventType(type);
		if (isPointer || isBridgeMouseEventType(type)) {
			const isEnterLeave =
				type === 'mouseenter' ||
				type === 'mouseleave' ||
				type === 'pointerenter' ||
				type === 'pointerleave';
			const capturedTarget =
				isPointer &&
				(type === 'pointermove' ||
					type === 'pointerrawupdate' ||
					type === 'pointerup' ||
					type === 'pointercancel') &&
				typeof ev.pointerId === 'number'
					? (doc._pointerCaptureTargets.get(Math.trunc(ev.pointerId)) ?? null)
					: null;
			const pointerTarget =
				doc._pointerLockElement ??
				capturedTarget ??
				(nodeId > 0
					? (doc.getNodeById(nodeId) ?? doc.body ?? doc)
					: (doc.body ?? doc));
			const relatedTargetNodeId =
				typeof ev.relatedTargetNodeId === 'number' && ev.relatedTargetNodeId > 0
					? ev.relatedTargetNodeId
					: null;
			const relatedTargetNode =
				relatedTargetNodeId !== null
					? (doc.getNodeById(relatedTargetNodeId) ?? null)
					: null;
			const defaultCancelable = isEnterLeave
				? false
				: typeof ev.cancelable === 'boolean'
					? ev.cancelable
					: type !== 'pointerrawupdate';
			const init: VirtualMouseEventInit & {
				pointerId?: number;
				width?: number;
				height?: number;
				pressure?: number;
				tangentialPressure?: number;
				tiltX?: number;
				tiltY?: number;
				twist?: number;
				pointerType?: string;
				isPrimary?: boolean;
			} = {
				bubbles: isEnterLeave ? false : bubbles,
				cancelable: defaultCancelable,
				composed,
				view: windowProxy,
				relatedTarget: relatedTargetNode,
				clientX: typeof ev.clientX === 'number' ? ev.clientX : undefined,
				clientY: typeof ev.clientY === 'number' ? ev.clientY : undefined,
				screenX: typeof ev.screenX === 'number' ? ev.screenX : undefined,
				screenY: typeof ev.screenY === 'number' ? ev.screenY : undefined,
				pageX: typeof ev.pageX === 'number' ? ev.pageX : undefined,
				pageY: typeof ev.pageY === 'number' ? ev.pageY : undefined,
				offsetX: typeof ev.offsetX === 'number' ? ev.offsetX : undefined,
				offsetY: typeof ev.offsetY === 'number' ? ev.offsetY : undefined,
				movementX: typeof ev.movementX === 'number' ? ev.movementX : undefined,
				movementY: typeof ev.movementY === 'number' ? ev.movementY : undefined,
				button: typeof ev.button === 'number' ? ev.button : undefined,
				buttons: typeof ev.buttons === 'number' ? ev.buttons : undefined,
				which:
					typeof ev.which === 'number'
						? ev.which
						: typeof ev.button === 'number'
							? ev.button + 1
							: 0,
				ctrlKey: typeof ev.ctrlKey === 'boolean' ? ev.ctrlKey : undefined,
				shiftKey: typeof ev.shiftKey === 'boolean' ? ev.shiftKey : undefined,
				altKey: typeof ev.altKey === 'boolean' ? ev.altKey : undefined,
				metaKey: typeof ev.metaKey === 'boolean' ? ev.metaKey : undefined,
				detail:
					typeof ev.detail === 'number'
						? ev.detail
						: type === 'click'
							? 1
							: type === 'dblclick'
								? 2
								: 0,
			};
			if (isPointer) {
				if (typeof ev.pointerId === 'number') init.pointerId = ev.pointerId;
				if (typeof ev.width === 'number') init.width = ev.width;
				if (typeof ev.height === 'number') init.height = ev.height;
				if (typeof ev.pressure === 'number') init.pressure = ev.pressure;
				if (typeof ev.tangentialPressure === 'number') {
					init.tangentialPressure = ev.tangentialPressure;
				}
				if (typeof ev.tiltX === 'number') init.tiltX = ev.tiltX;
				if (typeof ev.tiltY === 'number') init.tiltY = ev.tiltY;
				if (typeof ev.twist === 'number') init.twist = ev.twist;
				if (typeof ev.pointerType === 'string') {
					init.pointerType = ev.pointerType;
				}
				if (typeof ev.isPrimary === 'boolean') init.isPrimary = ev.isPrimary;
			}
			const vEvent = markVirtualEventTrusted(
				isPointer
					? new VirtualPointerEvent(type, init)
					: new VirtualMouseEvent(type, init),
			);
			const result = pointerTarget.dispatchEvent(vEvent);

			// Per Pointer Events spec, release implicit capture after pointerup/pointercancel.
			if (
				capturedTarget &&
				(type === 'pointerup' || type === 'pointercancel') &&
				typeof ev.pointerId === 'number'
			) {
				capturedTarget.releasePointerCapture(Math.trunc(ev.pointerId));
			}

			// Spec-compliant non-bubbling enter/leave synthesis from over/out:
			// - mouseover/pointerover -> mouseenter/pointerenter (outermost to innermost)
			// - mouseout/pointerout -> mouseleave/pointerleave (innermost to outermost)
			// on every VirtualElement ancestor of pointerTarget that is not and does
			// not contain relatedTargetNode.
			if (
				type === 'mouseover' ||
				type === 'mouseout' ||
				type === 'pointerover' ||
				type === 'pointerout'
			) {
				const isOver = type === 'mouseover' || type === 'pointerover';
				const derivedType =
					type === 'mouseover'
						? 'mouseenter'
						: type === 'mouseout'
							? 'mouseleave'
							: type === 'pointerover'
								? 'pointerenter'
								: 'pointerleave';
				const isSameOrContains = (
					ancestor: VirtualElement,
					candidate: VirtualNode | null,
				): boolean => {
					let cur: VirtualNode | null = candidate;
					while (cur) {
						if (cur === ancestor) return true;
						cur = cur.parentNode;
					}
					return false;
				};
				const chain: VirtualElement[] = [];
				let cur: VirtualNode | null =
					pointerTarget instanceof VirtualElement
						? pointerTarget
						: pointerTarget instanceof VirtualNode
							? pointerTarget.parentNode
							: null;
				while (cur) {
					if (cur instanceof VirtualElement) {
						if (
							relatedTargetNode !== null &&
							isSameOrContains(cur, relatedTargetNode)
						) {
							break;
						}
						chain.push(cur);
					}
					cur = cur.parentNode;
				}
				if (isOver) {
					chain.reverse();
				}
				const derivedInit = {
					...init,
					bubbles: false,
					cancelable: false,
				};
				for (let i = 0; i < chain.length; i++) {
					const derivedEv = markVirtualEventTrusted(
						isPointer
							? new VirtualPointerEvent(derivedType, derivedInit)
							: new VirtualMouseEvent(derivedType, derivedInit),
					);
					chain[i].dispatchEvent(derivedEv);
				}
			}

			return result;
		}

		if (isBridgeKeyEventType(type)) {
			const key = typeof ev.key === 'string' ? ev.key : undefined;
			const code = typeof ev.code === 'string' ? ev.code : undefined;
			const explicitKeyCode =
				typeof ev.keyCode === 'number' && ev.keyCode > 0
					? ev.keyCode
					: undefined;
			const explicitWhich =
				typeof ev.which === 'number' && ev.which > 0 ? ev.which : undefined;
			const explicitCharCode =
				typeof ev.charCode === 'number' && ev.charCode > 0
					? ev.charCode
					: undefined;
			const resolvedKeyCode =
				explicitKeyCode ??
				explicitWhich ??
				deriveBridgeLegacyKeyCode(key, code);
			const resolvedCharCode =
				explicitCharCode ??
				(type === 'keypress'
					? key && key.length === 1
						? key.charCodeAt(0)
						: resolvedKeyCode === 13
							? 13
							: 0
					: 0);
			const resolvedWhich =
				explicitWhich ??
				(type === 'keypress'
					? resolvedCharCode || resolvedKeyCode
					: resolvedKeyCode);
			const keyTarget =
				nodeId > 0
					? (doc.getNodeById(nodeId) ??
						doc._pointerLockElement ??
						doc._vdomActiveElement ??
						doc.body ??
						doc)
					: (doc._pointerLockElement ??
						doc._vdomActiveElement ??
						doc.body ??
						doc);
			const vEvent = new VirtualKeyboardEvent(type, {
				bubbles,
				cancelable,
				composed,
				view: windowProxy,
				key,
				code,
				location: typeof ev.location === 'number' ? ev.location : undefined,
				repeat: typeof ev.repeat === 'boolean' ? ev.repeat : undefined,
				isComposing:
					typeof ev.isComposing === 'boolean' ? ev.isComposing : undefined,
				charCode: resolvedCharCode,
				keyCode: resolvedKeyCode,
				which: resolvedWhich,
				ctrlKey: typeof ev.ctrlKey === 'boolean' ? ev.ctrlKey : undefined,
				shiftKey: typeof ev.shiftKey === 'boolean' ? ev.shiftKey : undefined,
				altKey: typeof ev.altKey === 'boolean' ? ev.altKey : undefined,
				metaKey: typeof ev.metaKey === 'boolean' ? ev.metaKey : undefined,
			});
			return keyTarget.dispatchEvent(markVirtualEventTrusted(vEvent));
		}

		if (type === 'input' || type === 'beforeinput') {
			const vEvent = new VirtualInputEvent(type, {
				bubbles,
				cancelable,
				composed,
				view: windowProxy,
				data:
					ev.data !== undefined
						? (ev.data as string | null)
						: ev.inputType === undefined && typeof ev.value === 'string'
							? ev.value
							: null,
				inputType:
					typeof ev.inputType === 'string' ? ev.inputType : 'insertText',
				isComposing:
					typeof ev.isComposing === 'boolean' ? ev.isComposing : false,
			});
			return eventTarget.dispatchEvent(markVirtualEventTrusted(vEvent));
		}

		if (
			type === 'compositionstart' ||
			type === 'compositionupdate' ||
			type === 'compositionend'
		) {
			const vEvent = new BridgeCompositionEvent(type, {
				bubbles,
				cancelable,
				composed,
				view: windowProxy,
				data: typeof ev.data === 'string' ? ev.data : '',
			});
			return eventTarget.dispatchEvent(markVirtualEventTrusted(vEvent));
		}

		if (
			type === 'focus' ||
			type === 'blur' ||
			type === 'focusin' ||
			type === 'focusout'
		) {
			const relatedTargetNodeId =
				typeof ev.relatedTargetNodeId === 'number' && ev.relatedTargetNodeId > 0
					? ev.relatedTargetNodeId
					: null;
			const relatedTargetNode =
				relatedTargetNodeId !== null
					? (doc.getNodeById(relatedTargetNodeId) ?? null)
					: null;
			const vEvent = new VirtualFocusEvent(type, {
				bubbles,
				cancelable,
				composed,
				view: windowProxy,
				relatedTarget: relatedTargetNode,
			});
			return eventTarget.dispatchEvent(markVirtualEventTrusted(vEvent));
		}

		if (isBridgeTransitionEventType(type)) {
			const vEvent = new BridgeTransitionEvent(type, {
				bubbles,
				cancelable,
				composed,
				propertyName:
					typeof ev.propertyName === 'string' ? ev.propertyName : '',
				elapsedTime:
					typeof ev.elapsedTime === 'number' && Number.isFinite(ev.elapsedTime)
						? ev.elapsedTime
						: 0,
				pseudoElement:
					typeof ev.pseudoElement === 'string' ? ev.pseudoElement : '',
			});
			return eventTarget.dispatchEvent(markVirtualEventTrusted(vEvent));
		}

		if (isBridgeAnimationEventType(type)) {
			const vEvent = new BridgeAnimationEvent(type, {
				bubbles,
				cancelable,
				composed,
				animationName:
					typeof ev.animationName === 'string' ? ev.animationName : '',
				elapsedTime:
					typeof ev.elapsedTime === 'number' && Number.isFinite(ev.elapsedTime)
						? ev.elapsedTime
						: 0,
				pseudoElement:
					typeof ev.pseudoElement === 'string' ? ev.pseudoElement : '',
			});
			return eventTarget.dispatchEvent(markVirtualEventTrusted(vEvent));
		}

		if (isBridgeToggleEventType(type)) {
			const vEvent = new VirtualToggleEvent(type, {
				bubbles,
				cancelable,
				composed,
				oldState: typeof ev.oldState === 'string' ? ev.oldState : '',
				newState: typeof ev.newState === 'string' ? ev.newState : '',
			});
			return eventTarget.dispatchEvent(markVirtualEventTrusted(vEvent));
		}

		if (type === 'selectionchange') {
			const res = eventTarget.dispatchEvent(
				new VirtualEvent('selectionchange', {
					bubbles: false,
					cancelable: false,
					composed: false,
				}),
			);
			if (eventTarget !== doc) {
				doc.dispatchEvent(
					new VirtualEvent('selectionchange', {
						bubbles: false,
						cancelable: false,
						composed: false,
					}),
				);
			}
			return res;
		}

		return eventTarget.dispatchEvent(
			new VirtualEvent(type, { bubbles, cancelable, composed }),
		);
	};

	const unsubMediaEvents = options.mediaBridge
		? options.mediaBridge.onMediaEvent((ev) => {
				if (disposed || !ev || typeof ev !== 'object') return;
				if (ev.kind === 'media' || ev.kind === 'ms' || ev.kind === 'sb') return;
				if (
					ev.type === 'pointerlockchange' ||
					ev.type === 'pointerlockerror' ||
					ev.type === 'fullscreenchange' ||
					ev.type === 'fullscreenerror'
				) {
					handleForwardedEvent(ev);
				}
			})
		: null;

	const docStyleSheetsCache = new WeakMap<
		VirtualDocument,
		{ version: number; sheets: VirtualStyleSheet[] }
	>();
	const collectDocumentStyleSheets = (
		rootDoc: VirtualDocument = doc,
	): VirtualStyleSheet[] => {
		const version = rootDoc._layoutMutationVersion;
		const cached = docStyleSheetsCache.get(rootDoc);
		if (cached && cached.version === version) {
			return cached.sheets;
		}
		const sheets: VirtualStyleSheet[] = [];
		const stack: VirtualNode[] = [rootDoc];
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (node instanceof VirtualElement) {
				const tag = node.localName;
				if (tag === 'style' || tag === 'link') {
					const s = (node as unknown as { sheet?: VirtualStyleSheet | null })
						.sheet;
					if (s) sheets.push(s);
				}
			}
			const children = node.childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				stack.push(children[i]);
			}
		}
		docStyleSheetsCache.set(rootDoc, { version, sheets });
		return sheets;
	};
	const styleSheetList = new BridgeStyleSheetList(() =>
		collectDocumentStyleSheets(doc),
	);
	const boundDocMethods = new WeakMap<Function, unknown>();
	let activeViewTransition: BridgeViewTransition | null = null;

	class BridgeViewTransition {
		readonly updateCallbackDone: Promise<void>;
		readonly ready: Promise<void>;
		readonly finished: Promise<void>;
		readonly types: Set<string>;
		private skipped = false;
		private readySettled = false;
		private finishedSettled = false;
		private rejectReady!: (reason?: unknown) => void;

		constructor(
			updateCallback?: () => unknown,
			types?: Iterable<string>,
			onSettle?: () => void,
		) {
			this.types = new Set<string>();
			if (types) {
				try {
					for (const t of types) {
						if (typeof t === 'string' && t) this.types.add(t);
					}
				} catch {
					// Ignore non-iterable types input.
				}
			}

			let resolveUpdate!: () => void;
			let rejectUpdate!: (reason?: unknown) => void;
			let resolveReady!: () => void;
			let resolveFinished!: () => void;
			let rejectFinished!: (reason?: unknown) => void;

			this.updateCallbackDone = new Promise<void>((res, rej) => {
				resolveUpdate = res;
				rejectUpdate = rej;
			});
			this.ready = new Promise<void>((res, rej) => {
				resolveReady = res;
				this.rejectReady = rej;
			});
			this.finished = new Promise<void>((res, rej) => {
				resolveFinished = res;
				rejectFinished = rej;
			});
			// Prevent unhandled-rejection crashes when callers only await `finished`.
			this.ready.catch(() => {});

			Promise.resolve()
				.then(async () => {
					if (disposed) {
						this.skipTransition();
						resolveUpdate();
						if (!this.finishedSettled) {
							this.finishedSettled = true;
							resolveFinished();
						}
						return;
					}
					try {
						if (typeof updateCallback === 'function') {
							let res: unknown;
							runCallback(() => {
								res = updateCallback();
							});
							if (
								res !== null &&
								(typeof res === 'object' || typeof res === 'function') &&
								typeof (res as PromiseLike<unknown>).then === 'function'
							) {
								await res;
							}
						}
						if (!disposed) {
							options.onFlushMutations?.();
						}
						resolveUpdate();
						if (!this.skipped && !this.readySettled) {
							this.readySettled = true;
							resolveReady();
						}
						if (!this.finishedSettled) {
							this.finishedSettled = true;
							resolveFinished();
						}
					} catch (err) {
						rejectUpdate(err);
						if (!this.readySettled) {
							this.readySettled = true;
							this.rejectReady(err);
						}
						if (!this.finishedSettled) {
							this.finishedSettled = true;
							rejectFinished(err);
						}
					} finally {
						onSettle?.();
					}
				})
				.catch(() => {});
		}

		skipTransition(): void {
			if (this.skipped) return;
			this.skipped = true;
			if (!this.readySettled) {
				this.readySettled = true;
				this.rejectReady(
					createBridgeDOMException('Transition was skipped', 'AbortError'),
				);
			}
		}
	}

	const startViewTransition = (
		callbackOrOptions?:
			(() => unknown) | { update?: () => unknown; types?: Iterable<string> },
	): BridgeViewTransition => {
		if (activeViewTransition) {
			activeViewTransition.skipTransition();
		}
		let vt: BridgeViewTransition | null = null;
		const onSettle = (): void => {
			if (activeViewTransition === vt) {
				activeViewTransition = null;
			}
		};
		if (typeof callbackOrOptions === 'function') {
			vt = new BridgeViewTransition(callbackOrOptions, undefined, onSettle);
		} else if (callbackOrOptions && typeof callbackOrOptions === 'object') {
			vt = new BridgeViewTransition(
				callbackOrOptions.update,
				callbackOrOptions.types,
				onSettle,
			);
		} else {
			vt = new BridgeViewTransition(undefined, undefined, onSettle);
		}
		activeViewTransition = vt;
		return vt;
	};

	const docOverrides: Record<string, unknown> = {
		createElement: (tagName: string) => createElementWithUpgrade(tagName),
		createElementNS: (ns: string | null, tagName: string) =>
			createElementWithUpgrade(tagName, ns),
		createAttribute: (localName: string) =>
			VirtualDocument.prototype.createAttribute.call(doc, localName),
		createAttributeNS: (ns: string | null, qualifiedName: string) =>
			VirtualDocument.prototype.createAttributeNS.call(doc, ns, qualifiedName),
		createProcessingInstruction: (target: string, data: string) =>
			VirtualDocument.prototype.createProcessingInstruction.call(
				doc,
				target,
				data,
			),
		createNSResolver: (nodeResolver: VirtualNode | null) =>
			VirtualDocument.prototype.createNSResolver.call(doc, nodeResolver),
		createCDATASection: (data: string) =>
			new BridgeCDATASection(doc, doc._allocateNodeId(), String(data)),
		open: openDocument,
		close: closeDocument,
		write: (...chunks: string[]) => {
			let out = '';
			for (let i = 0; i < chunks.length; i++) out += String(chunks[i]);
			return writeHtml(out);
		},
		writeln: (...chunks: string[]) => {
			let out = '';
			for (let i = 0; i < chunks.length; i++) out += String(chunks[i]);
			return writeHtml(`${out}\n`);
		},
		evaluate: evaluateDocumentXPath,
		createExpression: (expression: string) => ({
			evaluate: (
				ctx: VirtualNode,
				type: number = VirtualXPathResult.ANY_TYPE,
				res?: unknown,
			) => evaluateDocumentXPath(expression, ctx, null, type, res),
		}),
		implementation: domImplementation,
		createEvent: createLegacyEvent,
		createRange: () => new VirtualRange(doc),
		createTreeWalker: (
			root: VirtualNode,
			whatToShow: number = VirtualNodeFilter.SHOW_ALL,
			filter: VirtualNodeFilterCallback = null,
		) => {
			const actualRoot = root === (documentProxy as unknown) ? doc : root;
			return new VirtualTreeWalker(actualRoot, whatToShow, filter);
		},
		createNodeIterator: (
			root: VirtualNode,
			whatToShow: number = VirtualNodeFilter.SHOW_ALL,
			filter: VirtualNodeFilterCallback = null,
		) => {
			const actualRoot = root === (documentProxy as unknown) ? doc : root;
			return new VirtualNodeIterator(actualRoot, whatToShow, filter);
		},
		getSelection,
		startViewTransition,
		exitPointerLock: () => VirtualDocument.prototype.exitPointerLock.call(doc),
		webkitExitPointerLock: () =>
			VirtualDocument.prototype.exitPointerLock.call(doc),
		exitFullscreen: () => VirtualDocument.prototype.exitFullscreen.call(doc),
		fullscreenEnabled: true,
		hasFocus: () => !disposed && docHasFocus,
		compatMode: 'CSS1Compat',
		characterSet: 'UTF-8',
		charset: 'UTF-8',
		inputEncoding: 'UTF-8',
		contentType: 'text/html',
		referrer: typeof options.referrer === 'string' ? options.referrer : '',
		get visibilityState(): 'visible' | 'hidden' {
			return docVisibilityState;
		},
		get hidden(): boolean {
			return docVisibilityState === 'hidden';
		},
	};
	for (const k in docOverrides) {
		if (!Object.prototype.hasOwnProperty.call(docOverrides, k)) continue;
		const v = docOverrides[k];
		if (typeof v === 'function') {
			markNative(v, k);
		}
	}

	const initialDocInternalKeys = new Set<string>(
		Object.getOwnPropertyNames(doc).filter((k) => k !== 'location'),
	);
	const documentProxy = new Proxy(doc, {
		get(t, prop, receiver) {
			if (prop === 'URL' || prop === 'documentURI') return currentUrl;
			if (prop === 'baseURI') return getBaseUri();
			if (prop === 'domain') return parseUrlSafe(currentUrl).hostname;
			if (prop === 'cookie') return getCookie();
			if (prop === 'currentScript') return currentScript;
			if (prop === 'defaultView') {
				return options.getDefaultView ? options.getDefaultView() : windowProxy;
			}
			if (prop === 'location') return locationObj;
			if (prop === 'scrollingElement') return t.documentElement ?? t.body;
			if (prop === 'scripts') return t.getElementsByTagName('script');
			if (prop === 'forms') return t.getElementsByTagName('form');
			if (prop === 'images') return t.getElementsByTagName('img');
			if (prop === 'links') {
				return attachCollectionItemMethods(
					t.querySelectorAll('a[href], area[href]'),
					true,
				);
			}
			if (prop === 'styleSheets') return styleSheetList;
			if (prop === 'adoptedStyleSheets') return t.adoptedStyleSheets;
			if (prop === 'timeline') return t.timeline;
			if (prop === 'pointerLockElement') return t._pointerLockElement;
			if (prop === 'webkitPointerLockElement') return t._pointerLockElement;
			if (prop === 'fullscreenElement') return t._fullscreenElement;
			if (prop === 'fullscreenEnabled') return true;
			if (
				typeof prop === 'string' &&
				Object.prototype.hasOwnProperty.call(docOverrides, prop) &&
				!(
					Object.prototype.hasOwnProperty.call(t, prop) &&
					!initialDocInternalKeys.has(prop)
				)
			) {
				return docOverrides[prop];
			}
			const val = Reflect.get(t, prop, t);
			if (typeof val === 'function') {
				let cached = boundDocMethods.get(val);
				if (!cached) {
					cached = markNative(
						val.bind(t),
						typeof prop === 'string' ? prop : val.name,
						val.length,
					);
					boundDocMethods.set(val, cached);
				}
				return cached;
			}
			void receiver;
			return val;
		},
		set(t, prop, value) {
			if (prop === 'cookie') {
				setCookie(String(value));
				return true;
			}
			if (prop === 'location') {
				const resolved = parseUrlSafe(String(value), currentUrl).href;
				updateUrlState(resolved);
				options.onNavigate?.(resolved);
				return true;
			}
			if (prop === 'title') {
				t.title = String(value);
				return true;
			}
			if (prop === 'readyState') {
				t.readyState = value as 'loading' | 'interactive' | 'complete';
				return true;
			}
			if (prop === 'adoptedStyleSheets') {
				t.adoptedStyleSheets = Array.isArray(value)
					? value
					: Array.from(value as Iterable<unknown>);
				return true;
			}
			return Reflect.set(t, prop, value, t);
		},
		has(t, prop) {
			if (
				prop === 'URL' ||
				prop === 'documentURI' ||
				prop === 'baseURI' ||
				prop === 'domain' ||
				prop === 'cookie' ||
				prop === 'currentScript' ||
				prop === 'defaultView' ||
				prop === 'location' ||
				prop === 'activeElement' ||
				prop === 'scripts' ||
				prop === 'forms' ||
				prop === 'images' ||
				prop === 'links' ||
				prop === 'styleSheets' ||
				prop === 'adoptedStyleSheets' ||
				prop === 'timeline' ||
				prop === 'pointerLockElement' ||
				prop === 'webkitPointerLockElement' ||
				prop === 'fullscreenElement' ||
				prop === 'fullscreenEnabled'
			) {
				return true;
			}
			if (
				typeof prop === 'string' &&
				Object.prototype.hasOwnProperty.call(docOverrides, prop)
			) {
				return true;
			}
			return Reflect.has(t, prop);
		},
		ownKeys(t) {
			return Reflect.ownKeys(t).filter((k) => {
				if (typeof k !== 'string' || !initialDocInternalKeys.has(k)) {
					return true;
				}
				const desc = Reflect.getOwnPropertyDescriptor(t, k);
				return desc ? desc.configurable === false : false;
			});
		},
		getOwnPropertyDescriptor(t, prop) {
			if (typeof prop === 'string' && initialDocInternalKeys.has(prop)) {
				const desc = Reflect.getOwnPropertyDescriptor(t, prop);
				if (desc && desc.configurable !== false) return undefined;
				return desc;
			}
			return Reflect.getOwnPropertyDescriptor(t, prop);
		},
	});
	markNativeObject(documentProxy, 'HTMLDocument');

	// --- History ---
	const historyStack: HistoryEntry[] = [{ state: null, url: currentUrl }];
	let historyIndex = 0;
	let scrollRestoration: 'auto' | 'manual' = 'auto';

	const navigateHistoryIndex = (nextIdx: number): void => {
		if (nextIdx < 0 || nextIdx >= historyStack.length) return;
		if (nextIdx === historyIndex) return;
		const oldURL = currentUrl;
		historyIndex = nextIdx;
		const entry = historyStack[historyIndex];
		const newURL = entry.url;
		const oldHash = parseUrlSafe(oldURL).hash;
		const newHash = parseUrlSafe(newURL).hash;
		const hashChanged = oldHash !== newHash;
		updateUrlState(newURL);
		const ev = new VirtualPopStateEvent('popstate', {
			bubbles: false,
			cancelable: false,
			state: safeClone(entry.state),
		});
		const hashEv = hashChanged
			? new VirtualHashChangeEvent('hashchange', {
					bubbles: false,
					cancelable: false,
					oldURL,
					newURL,
				})
			: null;
		queueMicrotask(() => {
			if (!disposed) {
				windowEvents.dispatchEvent(ev);
				if (hashEv && !disposed) {
					windowEvents.dispatchEvent(hashEv);
				}
			}
		});
	};

	const pushStateImpl = (
		state: unknown,
		_unused: string,
		url?: string | URL | null,
	): void => {
		let nextUrl = currentUrl;
		if (url !== undefined && url !== null && String(url) !== '') {
			const resolved = parseUrlSafe(String(url), currentUrl);
			if (
				currentOrigin !== 'null' &&
				resolved.origin !== 'null' &&
				resolved.origin !== currentOrigin
			) {
				throw createBridgeDOMException(
					`Failed to execute 'pushState' on 'History': cross-origin URL "${resolved.href}"`,
					'SecurityError',
				);
			}
			nextUrl = resolved.href;
		}
		let clonedState: unknown;
		try {
			clonedState = safeClone(state);
		} catch {
			clonedState = null;
		}
		historyStack.length = historyIndex + 1;
		historyStack.push({ state: clonedState, url: nextUrl });
		historyIndex = historyStack.length - 1;
		updateUrlState(nextUrl);
	};
	const replaceStateImpl = (
		state: unknown,
		_unused: string,
		url?: string | URL | null,
	): void => {
		let nextUrl = currentUrl;
		if (url !== undefined && url !== null && String(url) !== '') {
			const resolved = parseUrlSafe(String(url), currentUrl);
			if (
				currentOrigin !== 'null' &&
				resolved.origin !== 'null' &&
				resolved.origin !== currentOrigin
			) {
				throw createBridgeDOMException(
					`Failed to execute 'replaceState' on 'History': cross-origin URL "${resolved.href}"`,
					'SecurityError',
				);
			}
			nextUrl = resolved.href;
		}
		let clonedState: unknown;
		try {
			clonedState = safeClone(state);
		} catch {
			clonedState = null;
		}
		historyStack[historyIndex] = {
			state: clonedState,
			url: nextUrl,
		};
		updateUrlState(nextUrl, { replace: true });
	};
	const backImpl = (): void => {
		navigateHistoryIndex(historyIndex - 1);
	};
	const forwardImpl = (): void => {
		navigateHistoryIndex(historyIndex + 1);
	};
	const goImpl = (delta = 0): void => {
		const step = Number(delta) | 0;
		if (step === 0) {
			options.onNavigate?.(currentUrl);
			return;
		}
		navigateHistoryIndex(historyIndex + step);
	};

	const historyObj = {
		get length() {
			return historyStack.length;
		},
		get state() {
			return historyStack[historyIndex]?.state ?? null;
		},
		get scrollRestoration() {
			return scrollRestoration;
		},
		set scrollRestoration(value: 'auto' | 'manual') {
			if (value === 'auto' || value === 'manual') {
				scrollRestoration = value;
			}
		},
		pushState(
			this: unknown,
			state: unknown,
			_unused: string,
			url?: string | URL | null,
		) {
			if (this && typeof this === 'object' && this !== historyObj) {
				const targetEntry = historyDispatchByObject.get(this);
				if (targetEntry) {
					targetEntry.pushState(state, _unused, url);
					return;
				}
			}
			pushStateImpl(state, _unused, url);
		},
		replaceState(
			this: unknown,
			state: unknown,
			_unused: string,
			url?: string | URL | null,
		) {
			if (this && typeof this === 'object' && this !== historyObj) {
				const targetEntry = historyDispatchByObject.get(this);
				if (targetEntry) {
					targetEntry.replaceState(state, _unused, url);
					return;
				}
			}
			replaceStateImpl(state, _unused, url);
		},
		back(this: unknown) {
			if (this && typeof this === 'object' && this !== historyObj) {
				const targetEntry = historyDispatchByObject.get(this);
				if (targetEntry) {
					targetEntry.back();
					return;
				}
			}
			backImpl();
		},
		forward(this: unknown) {
			if (this && typeof this === 'object' && this !== historyObj) {
				const targetEntry = historyDispatchByObject.get(this);
				if (targetEntry) {
					targetEntry.forward();
					return;
				}
			}
			forwardImpl();
		},
		go(this: unknown, delta = 0) {
			if (this && typeof this === 'object' && this !== historyObj) {
				const targetEntry = historyDispatchByObject.get(this);
				if (targetEntry) {
					targetEntry.go(delta);
					return;
				}
			}
			goImpl(delta);
		},
	};
	historyDispatchByObject.set(historyObj, {
		pushState: pushStateImpl,
		replaceState: replaceStateImpl,
		go: goImpl,
		back: backImpl,
		forward: forwardImpl,
	});

	// --- Navigator ---
	let clipboardText = '';
	const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
	const language = options.language ?? 'en-US';
	const languages = Object.freeze(
		options.languages ? [...options.languages] : [language, 'en'],
	);
	const navPlatform = options.platform ?? 'Linux x86_64';
	const uaPlatform = (() => {
		const p = navPlatform.toLowerCase();
		if (p.includes('win') || /windows/i.test(userAgent)) return 'Windows';
		if (p.includes('mac') || /mac os x|macintosh/i.test(userAgent))
			return 'macOS';
		if (p.includes('android') || /android/i.test(userAgent)) return 'Android';
		return 'Linux';
	})();
	const uaMobile = /Mobile|Android/i.test(userAgent);
	const chromeVerMatch = /Chrome\/((\d+)(?:\.\d+)*)/.exec(userAgent);
	const chromeMajor = chromeVerMatch?.[2] ?? '131';
	const chromeFull =
		chromeVerMatch?.[1] && chromeVerMatch[1].includes('.')
			? chromeVerMatch[1]
			: `${chromeMajor}.0.0.0`;
	const uaPlatformVersion =
		uaPlatform === 'Windows'
			? '15.0.0'
			: uaPlatform === 'macOS'
				? '14.6.1'
				: uaPlatform === 'Android'
					? '14.0.0'
					: '6.8.0';
	const uaBrands = Object.freeze([
		Object.freeze({ brand: 'Google Chrome', version: chromeMajor }),
		Object.freeze({ brand: 'Chromium', version: chromeMajor }),
		Object.freeze({ brand: 'Not_A Brand', version: '24' }),
	]);
	const userAgentDataObj = {
		brands: uaBrands,
		mobile: uaMobile,
		platform: uaPlatform,
		async getHighEntropyValues(hints: readonly string[] = []) {
			const out: Record<string, unknown> = {
				brands: uaBrands,
				mobile: uaMobile,
				platform: uaPlatform,
			};
			const list = Array.isArray(hints) ? hints : [];
			for (let i = 0; i < list.length; i++) {
				switch (list[i]) {
					case 'architecture':
						out.architecture = 'x86';
						break;
					case 'bitness':
						out.bitness = '64';
						break;
					case 'fullVersionList':
						out.fullVersionList = [
							{ brand: 'Google Chrome', version: chromeFull },
							{ brand: 'Chromium', version: chromeFull },
							{ brand: 'Not_A Brand', version: '24.0.0.0' },
						];
						break;
					case 'model':
						out.model = '';
						break;
					case 'platformVersion':
						out.platformVersion = uaPlatformVersion;
						break;
					case 'uaFullVersion':
						out.uaFullVersion = chromeFull;
						break;
					case 'wow64':
						out.wow64 = false;
						break;
					case 'formFactors':
						out.formFactors = uaMobile ? ['Mobile'] : ['Desktop'];
						break;
				}
			}
			return out;
		},
		toJSON() {
			return {
				brands: uaBrands,
				mobile: uaMobile,
				platform: uaPlatform,
			};
		},
	};
	markNativeObject(userAgentDataObj, 'NavigatorUAData');

	const gpuObj = new BridgeGPU();
	markNativeObject(gpuObj, 'GPU');

	const { plugins: pdfPlugins, mimeTypes: pdfMimeTypes } =
		buildChromePdfPlugins();

	const navigatorObj = {
		userAgent,
		appName: 'Netscape',
		appVersion: userAgent.startsWith('Mozilla/')
			? userAgent.slice(8)
			: userAgent,
		language,
		languages,
		platform: navPlatform,
		hardwareConcurrency: options.hardwareConcurrency ?? 4,
		deviceMemory: options.deviceMemory ?? 8,
		cookieEnabled: true,
		onLine: true,
		vendor: 'Google Inc.',
		maxTouchPoints: options.maxTouchPoints ?? 0,
		webdriver: false,
		userAgentData: userAgentDataObj,
		gpu: gpuObj,
		sendBeacon(url: string | URL, data?: BodyInit | null): boolean {
			const fn = resolveFetch();
			if (!fn) return false;
			const resolved = parseUrlSafe(String(url), getBaseUri()).href;
			try {
				const p = fn(resolved, {
					method: 'POST',
					body: data ?? undefined,
					keepalive: true,
				});
				if (p && typeof p.catch === 'function') {
					p.catch(() => {});
				}
				return true;
			} catch {
				return false;
			}
		},
		clipboard: {
			async writeText(text: string): Promise<void> {
				clipboardText = String(text);
			},
			async readText(): Promise<string> {
				return clipboardText;
			},
		},
		mimeTypes: pdfMimeTypes,
		plugins: pdfPlugins,
	};
	markNativeObject(navigatorObj.clipboard, 'Clipboard');
	markNativeObject(navigatorObj, 'Navigator');

	// --- Performance ---
	const hostPerf =
		typeof globalThis.performance !== 'undefined'
			? globalThis.performance
			: undefined;
	const timeOrigin = Date.now();
	const startPerfNow =
		hostPerf && typeof hostPerf.now === 'function' ? hostPerf.now() : 0;

	const navTimingEntry = new BridgePerformanceNavigationTiming(currentUrl);

	const navStart = Math.round(timeOrigin);
	const legacyPerformanceTiming = {
		navigationStart: navStart,
		unloadEventStart: 0,
		unloadEventEnd: 0,
		redirectStart: 0,
		redirectEnd: 0,
		fetchStart: navStart,
		domainLookupStart: navStart,
		domainLookupEnd: navStart,
		connectStart: navStart,
		connectEnd: navStart,
		secureConnectionStart: currentOrigin.startsWith('https://') ? navStart : 0,
		requestStart: navStart,
		responseStart: navStart,
		responseEnd: navStart,
		domLoading: navStart,
		domInteractive: navStart,
		domContentLoadedEventStart: navStart,
		domContentLoadedEventEnd: navStart,
		domComplete: navStart,
		loadEventStart: navStart,
		loadEventEnd: navStart,
		toJSON() {
			return {
				navigationStart: this.navigationStart,
				unloadEventStart: this.unloadEventStart,
				unloadEventEnd: this.unloadEventEnd,
				redirectStart: this.redirectStart,
				redirectEnd: this.redirectEnd,
				fetchStart: this.fetchStart,
				domainLookupStart: this.domainLookupStart,
				domainLookupEnd: this.domainLookupEnd,
				connectStart: this.connectStart,
				connectEnd: this.connectEnd,
				secureConnectionStart: this.secureConnectionStart,
				requestStart: this.requestStart,
				responseStart: this.responseStart,
				responseEnd: this.responseEnd,
				domLoading: this.domLoading,
				domInteractive: this.domInteractive,
				domContentLoadedEventStart: this.domContentLoadedEventStart,
				domContentLoadedEventEnd: this.domContentLoadedEventEnd,
				domComplete: this.domComplete,
				loadEventStart: this.loadEventStart,
				loadEventEnd: this.loadEventEnd,
			};
		},
	};
	markNativeObject(legacyPerformanceTiming, 'PerformanceTiming');

	const legacyPerformanceNavigation = {
		TYPE_NAVIGATE: 0,
		TYPE_RELOAD: 1,
		TYPE_BACK_FORWARD: 2,
		TYPE_RESERVED: 255,
		type: 0,
		redirectCount: 0,
		toJSON() {
			return {
				type: this.type,
				redirectCount: this.redirectCount,
			};
		},
	};
	markNativeObject(legacyPerformanceNavigation, 'PerformanceNavigation');

	const MAX_PERF_ENTRIES = 500;
	const perfEntries: BridgePerformanceEntry[] = [navTimingEntry];
	const pushPerfEntry = (entry: BridgePerformanceEntry): void => {
		if (perfEntries.length >= MAX_PERF_ENTRIES) {
			// Keep navigation timing at index 0 and drop oldest mark/measure.
			perfEntries.splice(perfEntries.length > 1 ? 1 : 0, 1);
		}
		perfEntries.push(entry);
	};

	const perfNow = (): number => {
		if (hostPerf && typeof hostPerf.now === 'function') {
			return Math.max(0, hostPerf.now() - startPerfNow);
		}
		return Math.max(0, Date.now() - timeOrigin);
	};

	const findLastMarkTime = (name: string): number => {
		for (let i = perfEntries.length - 1; i >= 0; i--) {
			const entry = perfEntries[i];
			if (entry.entryType === 'mark' && entry.name === name) {
				return entry.startTime;
			}
		}
		if (Object.prototype.hasOwnProperty.call(legacyPerformanceTiming, name)) {
			const raw = (legacyPerformanceTiming as Record<string, unknown>)[name];
			if (typeof raw === 'number') {
				return name === 'navigationStart' ? 0 : Math.max(0, raw - timeOrigin);
			}
		}
		if (Object.prototype.hasOwnProperty.call(navTimingEntry, name)) {
			const raw = (navTimingEntry as unknown as Record<string, unknown>)[name];
			if (typeof raw === 'number') {
				return Math.max(0, raw);
			}
		}
		throw createBridgeDOMException(
			`Performance mark "${name}" does not exist`,
			'SyntaxError',
		);
	};

	const memoryInfoObj = {
		jsHeapSizeLimit: 4294705152,
		totalJSHeapSize: 41943040,
		usedJSHeapSize: 29360128,
	};
	markNativeObject(memoryInfoObj, 'MemoryInfo');

	const performanceObj = {
		timeOrigin,
		timing: legacyPerformanceTiming,
		navigation: legacyPerformanceNavigation,
		memory: memoryInfoObj,
		now: perfNow,
		mark(
			name: string,
			markOptions?: { startTime?: number; detail?: unknown },
		): BridgePerformanceMark {
			const start =
				markOptions && typeof markOptions.startTime === 'number'
					? markOptions.startTime
					: perfNow();
			const entry = new BridgePerformanceMark(name, {
				startTime: start,
				detail: markOptions?.detail ?? null,
			});
			pushPerfEntry(entry);
			return entry;
		},
		measure(
			name: string,
			startOrOptions?:
				| string
				| {
						start?: string | number;
						end?: string | number;
						duration?: number;
						detail?: unknown;
				  },
			endMark?: string,
		): BridgePerformanceMeasure {
			let startTime = 0;
			let endTime = perfNow();
			let detail: unknown = null;

			if (typeof startOrOptions === 'string') {
				startTime = findLastMarkTime(startOrOptions);
				if (typeof endMark === 'string') {
					endTime = findLastMarkTime(endMark);
				}
			} else if (startOrOptions && typeof startOrOptions === 'object') {
				detail = startOrOptions.detail ?? null;
				if (typeof startOrOptions.start === 'number') {
					startTime = startOrOptions.start;
				} else if (typeof startOrOptions.start === 'string') {
					startTime = findLastMarkTime(startOrOptions.start);
				}
				if (typeof startOrOptions.end === 'number') {
					endTime = startOrOptions.end;
				} else if (typeof startOrOptions.end === 'string') {
					endTime = findLastMarkTime(startOrOptions.end);
				} else if (typeof startOrOptions.duration === 'number') {
					endTime = startTime + startOrOptions.duration;
				}
			}

			const entry = new BridgePerformanceMeasure(
				name,
				startTime,
				endTime - startTime,
				detail,
			);
			pushPerfEntry(entry);
			return entry;
		},
		getEntries(): BridgePerformanceEntry[] {
			return perfEntries.slice();
		},
		getEntriesByType(type: string): BridgePerformanceEntry[] {
			const out: BridgePerformanceEntry[] = [];
			for (let i = 0; i < perfEntries.length; i++) {
				const e = perfEntries[i];
				if (e.entryType === type) out.push(e);
			}
			return out;
		},
		getEntriesByName(name: string, type?: string): BridgePerformanceEntry[] {
			const out: BridgePerformanceEntry[] = [];
			for (let i = 0; i < perfEntries.length; i++) {
				const e = perfEntries[i];
				if (e.name === name && (type === undefined || e.entryType === type))
					out.push(e);
			}
			return out;
		},
		clearMarks(name?: string): void {
			let write = 0;
			const len = perfEntries.length;
			for (let i = 0; i < len; i++) {
				const entry = perfEntries[i];
				if (
					entry.entryType === 'mark' &&
					(name === undefined || entry.name === name)
				) {
					continue;
				}
				perfEntries[write++] = entry;
			}
			if (write !== len) perfEntries.length = write;
		},
		clearMeasures(name?: string): void {
			let write = 0;
			const len = perfEntries.length;
			for (let i = 0; i < len; i++) {
				const entry = perfEntries[i];
				if (
					entry.entryType === 'measure' &&
					(name === undefined || entry.name === name)
				) {
					continue;
				}
				perfEntries[write++] = entry;
			}
			if (write !== len) perfEntries.length = write;
		},
	};
	markNativeObject(performanceObj, 'Performance');

	// --- XMLHttpRequest backed by fetchFn ---
	class BridgeXMLHttpRequestUpload extends VirtualEventTarget {
		declare onloadstart: ((ev: VirtualEvent) => void) | null;
		declare onprogress: ((ev: VirtualEvent) => void) | null;
		declare onabort: ((ev: VirtualEvent) => void) | null;
		declare onerror: ((ev: VirtualEvent) => void) | null;
		declare onload: ((ev: VirtualEvent) => void) | null;
		declare ontimeout: ((ev: VirtualEvent) => void) | null;
		declare onloadend: ((ev: VirtualEvent) => void) | null;
	}
	for (const evName of [
		'loadstart',
		'progress',
		'abort',
		'error',
		'load',
		'timeout',
		'loadend',
	] as const) {
		installBridgeIdlHandler(BridgeXMLHttpRequestUpload.prototype, evName);
	}

	class BridgeXMLHttpRequest extends VirtualEventTarget {
		static readonly UNSENT = 0;
		static readonly OPENED = 1;
		static readonly HEADERS_RECEIVED = 2;
		static readonly LOADING = 3;
		static readonly DONE = 4;

		readonly UNSENT = 0;
		readonly OPENED = 1;
		readonly HEADERS_RECEIVED = 2;
		readonly LOADING = 3;
		readonly DONE = 4;

		readyState = 0;
		status = 0;
		statusText = '';
		responseURL = '';
		responseText = '';
		response: unknown = '';
		responseType: '' | 'text' | 'json' | 'arraybuffer' | 'blob' | 'document' =
			'';
		responseXML: VirtualDocument | null = null;
		timeout = 0;
		withCredentials = false;
		readonly upload = new BridgeXMLHttpRequestUpload();

		declare onreadystatechange: ((ev: VirtualEvent) => void) | null;
		declare onload: ((ev: VirtualEvent) => void) | null;
		declare onerror: ((ev: VirtualEvent) => void) | null;
		declare onabort: ((ev: VirtualEvent) => void) | null;
		declare ontimeout: ((ev: VirtualEvent) => void) | null;
		declare onprogress: ((ev: VirtualEvent) => void) | null;
		declare onloadstart: ((ev: VirtualEvent) => void) | null;
		declare onloadend: ((ev: VirtualEvent) => void) | null;

		private method = 'GET';
		private requestUrl = '';
		private requestHeaders = new Map<string, string>();
		private responseHeaders = new Map<string, string>();
		private abortController: AbortController | null = null;
		private timeoutId: ReturnType<typeof setTimeout> | null = null;

		private emit(
			type: string,
			progress?: {
				loaded?: number;
				total?: number;
				lengthComputable?: boolean;
			},
		): void {
			const isProgress =
				type === 'loadstart' ||
				type === 'progress' ||
				type === 'abort' ||
				type === 'error' ||
				type === 'load' ||
				type === 'timeout' ||
				type === 'loadend';
			const ev = isProgress
				? new VirtualProgressEvent(type, {
						bubbles: false,
						cancelable: false,
						lengthComputable: Boolean(progress?.lengthComputable),
						loaded: progress?.loaded ?? 0,
						total: progress?.total ?? 0,
					})
				: new VirtualEvent(type, { bubbles: false, cancelable: false });
			this.dispatchEvent(ev);
		}

		private clearPendingTimeout(): void {
			if (this.timeoutId !== null) {
				ownedTimers.delete(this.timeoutId);
				clearTimeout(this.timeoutId);
				this.timeoutId = null;
			}
		}

		private setReadyState(state: number): void {
			this.readyState = state;
			this.emit('readystatechange');
		}

		open(method: string, url: string | URL): void {
			this.clearPendingTimeout();
			if (this.abortController) {
				this.abortController.abort();
				activeXhrControllers.delete(this.abortController);
				this.abortController = null;
			}
			const m = String(method);
			this.method =
				m === 'GET' ||
				m === 'POST' ||
				m === 'HEAD' ||
				m === 'PUT' ||
				m === 'DELETE' ||
				m === 'OPTIONS' ||
				m === 'PATCH'
					? m
					: m.toUpperCase();
			this.requestUrl = parseUrlSafe(String(url), getBaseUri()).href;
			this.requestHeaders.clear();
			this.responseHeaders.clear();
			this.status = 0;
			this.statusText = '';
			this.responseURL = '';
			this.responseText = '';
			this.response = '';
			this.responseXML = null;
			this.setReadyState(BridgeXMLHttpRequest.OPENED);
		}

		setRequestHeader(name: string, value: string): void {
			if (this.readyState !== BridgeXMLHttpRequest.OPENED) {
				throw createBridgeDOMException(
					'XMLHttpRequest must be OPENED before setting headers',
					'InvalidStateError',
				);
			}
			const rawName = String(name);
			if (!isValidHttpHeaderName(rawName)) {
				throw createBridgeDOMException(
					`Failed to execute 'setRequestHeader' on 'XMLHttpRequest': '${rawName}' is not a valid HTTP header field name.`,
					'SyntaxError',
				);
			}
			const rawValue = String(value);
			for (let i = 0; i < rawValue.length; i++) {
				const c = rawValue.charCodeAt(i);
				if (c > 0xff || c === 0 || c === 0x0a || c === 0x0d) {
					throw createBridgeDOMException(
						`Failed to execute 'setRequestHeader' on 'XMLHttpRequest': Invalid header value.`,
						'SyntaxError',
					);
				}
			}
			const key = rawName.toLowerCase();
			const prev = this.requestHeaders.get(key);
			this.requestHeaders.set(
				key,
				prev !== undefined ? `${prev}, ${rawValue}` : rawValue,
			);
		}

		getResponseHeader(name: string): string | null {
			const s = typeof name === 'string' ? name : String(name);
			return this.responseHeaders.get(s.toLowerCase()) ?? null;
		}

		getAllResponseHeaders(): string {
			if (this.responseHeaders.size === 0) return '';
			let out = '';
			for (const [k, v] of this.responseHeaders) {
				out += `${k}: ${v}\r\n`;
			}
			return out;
		}

		overrideMimeType(_mime: string): void {
			// Accepted for compatibility.
		}

		abort(): void {
			if (this.timeoutId !== null) {
				ownedTimers.delete(this.timeoutId);
				clearTimeout(this.timeoutId);
				this.timeoutId = null;
			}
			if (this.abortController) {
				this.abortController.abort();
				activeXhrControllers.delete(this.abortController);
				this.abortController = null;
			}
			if (
				this.readyState !== BridgeXMLHttpRequest.UNSENT &&
				this.readyState !== BridgeXMLHttpRequest.DONE
			) {
				this.setReadyState(BridgeXMLHttpRequest.DONE);
				this.emit('abort');
				this.emit('loadend');
			}
			this.readyState = BridgeXMLHttpRequest.UNSENT;
		}

		send(body?: BodyInit | null): void {
			if (this.readyState !== BridgeXMLHttpRequest.OPENED) {
				throw createBridgeDOMException(
					'XMLHttpRequest must be OPENED before send()',
					'InvalidStateError',
				);
			}
			if (disposed) return;

			const fn = resolveFetch();
			if (!fn) {
				queueMicrotask(() => {
					if (disposed) return;
					this.setReadyState(BridgeXMLHttpRequest.DONE);
					this.emit('error');
					this.emit('loadend');
				});
				return;
			}

			const controller = new AbortController();
			this.abortController = controller;
			activeXhrControllers.add(controller);

			let timedOut = false;
			if (this.timeout > 0 && Number.isFinite(this.timeout)) {
				this.timeoutId = setTimeout(
					() => {
						if (this.timeoutId !== null) {
							ownedTimers.delete(this.timeoutId);
							this.timeoutId = null;
						}
						timedOut = true;
						controller.abort();
					},
					Math.min(this.timeout, 0x7fffffff),
				);
				ownedTimers.add(this.timeoutId);
			}

			const headers: Record<string, string> = Object.create(null);
			for (const [k, v] of this.requestHeaders) {
				headers[k] = v;
			}

			const init: RequestInit = {
				method: this.method,
				headers,
				signal: controller.signal,
				credentials: this.withCredentials ? 'include' : 'same-origin',
			};
			if (
				body !== undefined &&
				body !== null &&
				this.method !== 'GET' &&
				this.method !== 'HEAD'
			) {
				init.body = body;
			}

			this.emit('loadstart');

			fn(this.requestUrl, init)
				.then(async (resp) => {
					if (disposed || controller.signal.aborted) return;

					this.status = resp.status;
					this.statusText = resp.statusText;
					this.responseURL = resp.url || this.requestUrl;
					this.responseHeaders.clear();
					if (resp.headers && typeof resp.headers.forEach === 'function') {
						resp.headers.forEach((v, k) => {
							this.responseHeaders.set(k.toLowerCase(), v);
						});
					}
					const contentLengthHeader =
						this.responseHeaders.get('content-length');
					const totalBytes =
						contentLengthHeader !== undefined &&
						Number.isFinite(Number(contentLengthHeader)) &&
						Number(contentLengthHeader) > 0
							? Number(contentLengthHeader)
							: 0;
					const hasTotal = totalBytes > 0;
					let loadedBytes = 0;
					this.setReadyState(BridgeXMLHttpRequest.HEADERS_RECEIVED);

					if (this.responseType === 'arraybuffer') {
						this.setReadyState(BridgeXMLHttpRequest.LOADING);
						const buf = await resp.arrayBuffer();
						loadedBytes = buf.byteLength;
						this.response = buf;
						this.emit('progress', {
							loaded: loadedBytes,
							total: hasTotal ? totalBytes : loadedBytes,
							lengthComputable: hasTotal || loadedBytes > 0,
						});
					} else if (this.responseType === 'blob') {
						this.setReadyState(BridgeXMLHttpRequest.LOADING);
						const blob =
							typeof resp.blob === 'function'
								? await resp.blob()
								: new Blob([await resp.arrayBuffer()]);
						loadedBytes = blob.size;
						this.response = blob;
						this.emit('progress', {
							loaded: loadedBytes,
							total: hasTotal ? totalBytes : loadedBytes,
							lengthComputable: hasTotal || loadedBytes > 0,
						});
					} else if (this.responseType === 'json') {
						this.setReadyState(BridgeXMLHttpRequest.LOADING);
						const text = await resp.text();
						loadedBytes = utf8ByteLength(text);
						this.responseText = text;
						try {
							this.response = JSON.parse(text);
						} catch {
							this.response = null;
						}
						this.emit('progress', {
							loaded: loadedBytes,
							total: hasTotal ? totalBytes : loadedBytes,
							lengthComputable: hasTotal || loadedBytes > 0,
						});
					} else if (this.responseType === 'document') {
						this.setReadyState(BridgeXMLHttpRequest.LOADING);
						const text = await resp.text();
						loadedBytes = utf8ByteLength(text);
						this.responseText = text;
						const rawCt =
							this.responseHeaders.get('content-type') || 'text/html';
						const semiIdx = rawCt.indexOf(';');
						const ct = (semiIdx === -1 ? rawCt : rawCt.slice(0, semiIdx))
							.trim()
							.toLowerCase();
						const parseMime =
							ct === 'text/xml' ||
							ct === 'application/xml' ||
							ct === 'image/svg+xml' ||
							ct === 'application/xhtml+xml'
								? ct
								: 'text/html';
						const parsedDoc = new BridgeDOMParser().parseFromString(
							text,
							parseMime,
						);
						this.responseXML = parsedDoc;
						this.response = parsedDoc;
						this.emit('progress', {
							loaded: loadedBytes,
							total: hasTotal ? totalBytes : loadedBytes,
							lengthComputable: hasTotal || loadedBytes > 0,
						});
					} else if (resp.body && typeof resp.body.getReader === 'function') {
						const reader = resp.body.getReader();
						const decoder = new TextDecoder('utf-8');
						const onAbortRead = () => {
							reader.cancel().catch(() => {});
						};
						controller.signal.addEventListener('abort', onAbortRead, {
							once: true,
						});
						let accumulated = '';
						let emittedLoading = false;
						try {
							while (true) {
								const { done, value } = await reader.read();
								if (done) break;
								if (disposed || controller.signal.aborted) break;
								if (value && value.byteLength > 0) {
									loadedBytes += value.byteLength;
									const chunkText = decoder.decode(value, { stream: true });
									if (chunkText.length > 0) {
										accumulated += chunkText;
										this.responseText = accumulated;
										this.response = accumulated;
										if (!emittedLoading) {
											emittedLoading = true;
											this.setReadyState(BridgeXMLHttpRequest.LOADING);
										} else {
											this.readyState = BridgeXMLHttpRequest.LOADING;
											this.emit('readystatechange');
										}
										this.emit('progress', {
											loaded: loadedBytes,
											total: totalBytes,
											lengthComputable: hasTotal,
										});
									}
								}
							}
							if (!disposed && !controller.signal.aborted) {
								const tail = decoder.decode();
								if (tail.length > 0) {
									accumulated += tail;
									this.responseText = accumulated;
									this.response = accumulated;
									if (!emittedLoading) {
										emittedLoading = true;
										this.setReadyState(BridgeXMLHttpRequest.LOADING);
									} else {
										this.readyState = BridgeXMLHttpRequest.LOADING;
										this.emit('readystatechange');
									}
									this.emit('progress', {
										loaded: loadedBytes,
										total: hasTotal ? totalBytes : loadedBytes,
										lengthComputable: hasTotal,
									});
								} else if (!emittedLoading) {
									this.responseText = accumulated;
									this.response = accumulated;
									this.setReadyState(BridgeXMLHttpRequest.LOADING);
									this.emit('progress', {
										loaded: loadedBytes,
										total: hasTotal ? totalBytes : loadedBytes,
										lengthComputable: hasTotal,
									});
								}
							}
						} finally {
							controller.signal.removeEventListener('abort', onAbortRead);
							reader.releaseLock();
						}
					} else {
						this.setReadyState(BridgeXMLHttpRequest.LOADING);
						const text = await resp.text();
						loadedBytes = utf8ByteLength(text);
						this.responseText = text;
						this.response = text;
						this.emit('progress', {
							loaded: loadedBytes,
							total: hasTotal ? totalBytes : loadedBytes,
							lengthComputable: hasTotal || loadedBytes > 0,
						});
					}

					this.clearPendingTimeout();
					activeXhrControllers.delete(controller);
					this.abortController = null;
					if (disposed || controller.signal.aborted) return;

					const finalProgress = {
						loaded: loadedBytes,
						total: hasTotal ? totalBytes : loadedBytes,
						lengthComputable: hasTotal || loadedBytes > 0,
					};
					this.setReadyState(BridgeXMLHttpRequest.DONE);
					this.emit('load', finalProgress);
					this.emit('loadend', finalProgress);
				})
				.catch(() => {
					if (this.timeoutId !== null) {
						ownedTimers.delete(this.timeoutId);
						clearTimeout(this.timeoutId);
						this.timeoutId = null;
					}
					activeXhrControllers.delete(controller);
					this.abortController = null;
					if (disposed) return;

					if (this.readyState === BridgeXMLHttpRequest.UNSENT) return;
					this.setReadyState(BridgeXMLHttpRequest.DONE);
					if (timedOut) {
						this.emit('timeout');
					} else if (controller.signal.aborted) {
						this.emit('abort');
					} else {
						this.emit('error');
					}
					this.emit('loadend');
				});
		}
	}

	for (const evName of [
		'readystatechange',
		'load',
		'error',
		'abort',
		'timeout',
		'progress',
		'loadstart',
		'loadend',
	] as const) {
		installBridgeIdlHandler(BridgeXMLHttpRequest.prototype, evName);
	}

	// --- Observers ---
	const activeResizeObservers = new Set<BridgeResizeObserver>();
	const observedResizeNodeCounts = new Map<number, number>();
	const activeIntersectionObservers = new Set<BridgeIntersectionObserver>();
	let observerPollTimer: ReturnType<typeof setInterval> | null = null;
	let lastObserverPollVersion = -1;
	let lastObserverPollViewportW = -1;
	let lastObserverPollViewportH = -1;
	let observerPollQueued = false;
	let idleZeroRechecks = 0;

	const pollLayoutObservers = (force = false): void => {
		observerPollQueued = false;
		if (disposed) {
			if (observerPollTimer !== null) {
				clearInterval(observerPollTimer);
				observerPollTimer = null;
			}
			return;
		}
		if (
			activeResizeObservers.size === 0 &&
			activeIntersectionObservers.size === 0
		) {
			if (observerPollTimer !== null) {
				clearInterval(observerPollTimer);
				observerPollTimer = null;
			}
			return;
		}
		const layoutVer = doc._layoutMutationVersion;
		const layoutOrViewportChanged =
			force ||
			layoutVer !== lastObserverPollVersion ||
			viewportWidth !== lastObserverPollViewportW ||
			viewportHeight !== lastObserverPollViewportH;
		if (!layoutOrViewportChanged) {
			// Bound idle zero-sized target re-checks so genuinely 0x0 targets
			// (e.g. hidden canvases) do not allocate rects/entries on every tick.
			if (idleZeroRechecks < 3) {
				idleZeroRechecks++;
				const roSize = activeResizeObservers.size;
				if (roSize === 1) {
					const single = activeResizeObservers.values().next().value;
					if (single && single._hasZeroSizedTargets()) {
						single._checkChanges(true);
					}
				} else if (roSize > 1) {
					for (const obs of [...activeResizeObservers]) {
						if (obs._hasZeroSizedTargets()) {
							obs._checkChanges(true);
						}
					}
				}
			}
			return;
		}
		idleZeroRechecks = 0;
		lastObserverPollVersion = layoutVer;
		lastObserverPollViewportW = viewportWidth;
		lastObserverPollViewportH = viewportHeight;
		const roSize = activeResizeObservers.size;
		if (roSize === 1) {
			const single = activeResizeObservers.values().next().value;
			if (single) single._checkChanges();
		} else if (roSize > 1) {
			for (const obs of [...activeResizeObservers]) {
				obs._checkChanges();
			}
		}
		const ioSize = activeIntersectionObservers.size;
		if (ioSize === 1) {
			const single = activeIntersectionObservers.values().next().value;
			if (single) single._checkChanges();
		} else if (ioSize > 1) {
			for (const obs of [...activeIntersectionObservers]) {
				obs._checkChanges();
			}
		}
	};

	const scheduleLayoutObserverPoll = (): void => {
		if (
			disposed ||
			observerPollQueued ||
			(activeResizeObservers.size === 0 &&
				activeIntersectionObservers.size === 0)
		) {
			return;
		}
		observerPollQueued = true;
		queueMicrotask(() => pollLayoutObservers(true));
	};

	const ensureObserverPollTimer = (): void => {
		if (disposed || observerPollTimer !== null) return;
		observerPollTimer = setInterval(() => pollLayoutObservers(false), 120);
		if (
			observerPollTimer &&
			typeof (observerPollTimer as unknown as { unref?: () => void }).unref ===
				'function'
		) {
			(observerPollTimer as unknown as { unref: () => void }).unref();
		}
	};

	const maybeStopObserverPollTimer = (): void => {
		if (
			activeResizeObservers.size === 0 &&
			activeIntersectionObservers.size === 0 &&
			observerPollTimer !== null
		) {
			clearInterval(observerPollTimer);
			observerPollTimer = null;
		}
	};

	class BridgeResizeObserverEntry {
		private readonly _init: ResizeObserverEntryLike;
		declare readonly target: VirtualElement;
		declare readonly contentRect: VirtualDOMRect;
		declare readonly borderBoxSize: ReadonlyArray<{
			readonly inlineSize: number;
			readonly blockSize: number;
		}>;
		declare readonly contentBoxSize: ReadonlyArray<{
			readonly inlineSize: number;
			readonly blockSize: number;
		}>;
		declare readonly devicePixelContentBoxSize: ReadonlyArray<{
			readonly inlineSize: number;
			readonly blockSize: number;
		}>;

		constructor(init: ResizeObserverEntryLike) {
			this._init = init;
		}
	}

	class BridgeIntersectionObserverEntry {
		private readonly _init: IntersectionObserverEntryLike;
		declare readonly target: VirtualElement;
		declare readonly boundingClientRect: VirtualDOMRect;
		declare readonly intersectionRect: VirtualDOMRect;
		declare readonly rootBounds: VirtualDOMRect;
		declare readonly isIntersecting: boolean;
		declare readonly intersectionRatio: number;
		declare readonly time: number;

		constructor(init: IntersectionObserverEntryLike) {
			this._init = init;
		}
	}

	for (const prop of [
		'target',
		'boundingClientRect',
		'intersectionRect',
		'rootBounds',
		'isIntersecting',
		'intersectionRatio',
		'time',
	] as const) {
		Object.defineProperty(BridgeIntersectionObserverEntry.prototype, prop, {
			configurable: true,
			enumerable: true,
			get(this: { _init?: IntersectionObserverEntryLike }) {
				return this._init?.[prop];
			},
		});
	}

	for (const prop of [
		'target',
		'contentRect',
		'borderBoxSize',
		'contentBoxSize',
		'devicePixelContentBoxSize',
	] as const) {
		Object.defineProperty(BridgeResizeObserverEntry.prototype, prop, {
			configurable: true,
			enumerable: true,
			get(this: { _init?: ResizeObserverEntryLike }) {
				return this._init?.[prop];
			},
		});
	}

	class BridgeResizeObserver {
		private readonly callback: (
			entries: ResizeObserverEntryLike[],
			observer: BridgeResizeObserver,
		) => void;
		private readonly targets = new Set<VirtualElement>();
		private readonly targetBoxes = new WeakMap<VirtualElement, string>();
		private readonly lastSizes = new WeakMap<
			VirtualElement,
			{ w: number; h: number }
		>();
		private readonly zeroSizedTargets = new Set<VirtualElement>();
		private readonly pendingInitialTimers = new Map<
			VirtualElement,
			ReturnType<typeof setTimeout>
		>();

		constructor(
			callback: (
				entries: ResizeObserverEntryLike[],
				observer: BridgeResizeObserver,
			) => void,
		) {
			if (typeof callback !== 'function') {
				throw new TypeError('ResizeObserver requires a callback function');
			}
			this.callback = callback;
		}

		private makeEntry(
			el: VirtualElement,
			rect: VirtualDOMRect,
		): BridgeResizeObserverEntry {
			const clientW = el.clientWidth;
			const clientH = el.clientHeight;
			const contentW = clientW > 0 ? clientW : rect.width;
			const contentH = clientH > 0 ? clientH : rect.height;
			const borderW = rect.width > 0 ? rect.width : contentW;
			const borderH = rect.height > 0 ? rect.height : contentH;
			const contentRect: VirtualDOMRect =
				contentW === rect.width && contentH === rect.height
					? rect
					: Object.freeze({
							x: rect.x,
							y: rect.y,
							width: contentW,
							height: contentH,
							top: rect.top,
							left: rect.left,
							right: rect.left + contentW,
							bottom: rect.top + contentH,
						});
			const borderBox = Object.freeze({
				inlineSize: borderW,
				blockSize: borderH,
			});
			const contentBox = Object.freeze({
				inlineSize: contentW,
				blockSize: contentH,
			});
			const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1;
			const devicePixelBox = Object.freeze({
				inlineSize: Math.round(contentW * dpr),
				blockSize: Math.round(contentH * dpr),
			});
			return new BridgeResizeObserverEntry({
				target: el,
				contentRect,
				borderBoxSize: Object.freeze([borderBox]),
				contentBoxSize: Object.freeze([contentBox]),
				devicePixelContentBoxSize: Object.freeze([devicePixelBox]),
			});
		}

		private getObservedSize(
			el: VirtualElement,
			entry: BridgeResizeObserverEntry,
		): { w: number; h: number } {
			const boxType = this.targetBoxes.get(el) ?? 'content-box';
			if (boxType === 'border-box') {
				const b = entry.borderBoxSize[0];
				return { w: b.inlineSize, h: b.blockSize };
			}
			if (boxType === 'device-pixel-content-box') {
				const d = entry.devicePixelContentBoxSize[0];
				return { w: d.inlineSize, h: d.blockSize };
			}
			const c = entry.contentBoxSize[0];
			return { w: c.inlineSize, h: c.blockSize };
		}

		observe(el: VirtualElement, observeOptions?: { box?: string }): void {
			if (!el || !(el instanceof VirtualElement)) return;
			const rawBox = observeOptions?.box;
			if (
				rawBox !== undefined &&
				rawBox !== 'content-box' &&
				rawBox !== 'border-box' &&
				rawBox !== 'device-pixel-content-box'
			) {
				throw new TypeError(
					`Failed to execute 'observe' on 'ResizeObserver': The provided value '${String(rawBox)}' is not a valid enum value of type ResizeObserverBoxOptions.`,
				);
			}
			const boxType = rawBox ?? 'content-box';
			this.targetBoxes.set(el, boxType);
			const isNew = !this.targets.has(el);
			this.targets.add(el);
			if (isNew && el.nodeId > 0) {
				const prev = observedResizeNodeCounts.get(el.nodeId) ?? 0;
				observedResizeNodeCounts.set(el.nodeId, prev + 1);
				if (prev === 0) {
					options.onObserveLayout?.(el.nodeId, true);
				}
			}
			activeResizeObservers.add(this);
			ensureObserverPollTimer();
			const existingTimer = this.pendingInitialTimers.get(el);
			if (existingTimer !== undefined) {
				clearTimeout(existingTimer);
				this.pendingInitialTimers.delete(el);
			}
			// Schedule initial delivery in a macrotask so host LAYOUT_SYNC can
			// populate real geometry before callbacks initialize canvases.
			const timer = setTimeout(() => {
				this.pendingInitialTimers.delete(el);
				if (disposed || !this.targets.has(el)) return;
				const rect = el.getBoundingClientRect();
				const entry = this.makeEntry(el, rect);
				const size = this.getObservedSize(el, entry);
				const prev = this.lastSizes.get(el);
				if (prev && prev.w === size.w && prev.h === size.h) return;
				this.lastSizes.set(el, size);
				if (size.w === 0 || size.h === 0) {
					this.zeroSizedTargets.add(el);
				} else {
					this.zeroSizedTargets.delete(el);
				}
				try {
					this.callback([entry], this);
				} catch {
					// Isolate ResizeObserver callback errors.
				}
			}, 0);
			if (
				typeof (timer as unknown as { unref?: () => void }).unref === 'function'
			) {
				(timer as unknown as { unref: () => void }).unref();
			}
			this.pendingInitialTimers.set(el, timer);
		}

		_hasZeroSizedTargets(): boolean {
			if (this.zeroSizedTargets.size === 0) return false;
			for (const el of this.zeroSizedTargets) {
				if (!el.isConnected) {
					this.zeroSizedTargets.delete(el);
					this.lastSizes.delete(el);
				}
			}
			return this.zeroSizedTargets.size > 0;
		}

		_checkChanges(onlyZeroSized = false): void {
			if (disposed || this.targets.size === 0) return;
			if (onlyZeroSized && this.zeroSizedTargets.size === 0) return;
			const targets = onlyZeroSized ? this.zeroSizedTargets : this.targets;
			const changed: BridgeResizeObserverEntry[] = [];
			for (const el of targets) {
				if (!el.isConnected) {
					this.zeroSizedTargets.delete(el);
					this.lastSizes.delete(el);
					continue;
				}
				const rect = el.getBoundingClientRect();
				const entry = this.makeEntry(el, rect);
				const size = this.getObservedSize(el, entry);
				const isZero = size.w === 0 || size.h === 0;
				const wasZero = this.zeroSizedTargets.has(el);
				const prev = this.lastSizes.get(el);
				if (isZero) {
					this.zeroSizedTargets.add(el);
				} else if (wasZero) {
					this.zeroSizedTargets.delete(el);
				}
				if (
					!prev ||
					prev.w !== size.w ||
					prev.h !== size.h ||
					(wasZero && !isZero)
				) {
					this.lastSizes.set(el, size);
					changed.push(entry);
				}
			}
			if (changed.length > 0) {
				try {
					this.callback(changed, this);
				} catch {
					// Isolate ResizeObserver callback errors.
				}
			}
		}

		unobserve(el: VirtualElement): void {
			const timer = this.pendingInitialTimers.get(el);
			if (timer !== undefined) {
				clearTimeout(timer);
				this.pendingInitialTimers.delete(el);
			}
			if (this.targets.delete(el) && el.nodeId > 0) {
				const prev = observedResizeNodeCounts.get(el.nodeId) ?? 0;
				if (prev <= 1) {
					observedResizeNodeCounts.delete(el.nodeId);
					options.onObserveLayout?.(el.nodeId, false);
				} else {
					observedResizeNodeCounts.set(el.nodeId, prev - 1);
				}
			}
			this.targetBoxes.delete(el);
			this.lastSizes.delete(el);
			this.zeroSizedTargets.delete(el);
			if (this.targets.size === 0) {
				activeResizeObservers.delete(this);
				maybeStopObserverPollTimer();
			}
		}

		disconnect(): void {
			for (const timer of this.pendingInitialTimers.values()) {
				clearTimeout(timer);
			}
			this.pendingInitialTimers.clear();
			for (const el of this.targets) {
				this.targetBoxes.delete(el);
				this.lastSizes.delete(el);
				if (el.nodeId > 0) {
					const prev = observedResizeNodeCounts.get(el.nodeId) ?? 0;
					if (prev <= 1) {
						observedResizeNodeCounts.delete(el.nodeId);
						options.onObserveLayout?.(el.nodeId, false);
					} else {
						observedResizeNodeCounts.set(el.nodeId, prev - 1);
					}
				}
			}
			this.targets.clear();
			this.zeroSizedTargets.clear();
			activeResizeObservers.delete(this);
			maybeStopObserverPollTimer();
		}
	}

	const isHiddenInDomTree = (el: VirtualElement): boolean => {
		let cur: VirtualNode | null = el;
		while (cur) {
			if (cur instanceof VirtualElement) {
				if (cur.hasAttribute('hidden')) return true;
				const styleObj = cur.style as
					{ getPropertyValue?: (prop: string) => string } | undefined;
				if (typeof styleObj?.getPropertyValue === 'function') {
					const disp = styleObj
						.getPropertyValue('display')
						.trim()
						.toLowerCase();
					if (disp === 'none') return true;
				}
			}
			if (cur.parentNode) {
				cur = cur.parentNode;
			} else if (cur instanceof VirtualShadowRoot) {
				cur = cur.host;
			} else {
				cur = null;
			}
		}
		return false;
	};

	interface BridgeMarginSpec {
		value: number;
		unit: 'px' | '%';
	}

	const parseBridgeRootMargin = (
		raw = '0px',
	): [
		BridgeMarginSpec,
		BridgeMarginSpec,
		BridgeMarginSpec,
		BridgeMarginSpec,
	] => {
		const trimmed = String(raw).trim();
		const s = trimmed || '0px';
		const len = s.length;
		const parsed: BridgeMarginSpec[] = [];
		let i = 0;
		while (i < len) {
			while (i < len && isBridgeWsAt(s, i)) i++;
			if (i >= len) break;
			const start = i;
			while (i < len && !isBridgeWsAt(s, i)) i++;
			if (parsed.length === 4) {
				throw createBridgeDOMException(
					"Failed to construct 'IntersectionObserver': rootMargin must be specified in pixels or percent.",
					'SyntaxError',
				);
			}
			const tokLen = i - start;
			let unit: 'px' | '%' | '' = '';
			let end = i;
			if (tokLen >= 2 && s.charCodeAt(i - 1) === 37) {
				unit = '%';
				end = i - 1;
			} else if (
				tokLen >= 3 &&
				s.charCodeAt(i - 2) === 112 &&
				s.charCodeAt(i - 1) === 120
			) {
				unit = 'px';
				end = i - 2;
			}
			let valid = unit !== '';
			let j = start;
			if (valid) {
				const c0 = s.charCodeAt(j);
				if (c0 === 43 || c0 === 45) {
					j++;
					if (j >= end) valid = false;
				}
			}
			if (valid) {
				const intStart = j;
				while (j < end) {
					const c = s.charCodeAt(j);
					if (c >= 48 && c <= 57) j++;
					else break;
				}
				const hasInt = j > intStart;
				if (j < end) {
					if (s.charCodeAt(j) !== 46) {
						valid = false;
					} else {
						j++;
						const fracStart = j;
						while (j < end) {
							const c = s.charCodeAt(j);
							if (c >= 48 && c <= 57) j++;
							else break;
						}
						if (j === fracStart || j !== end) valid = false;
					}
				} else if (!hasInt) {
					valid = false;
				}
			}
			if (!valid) {
				throw createBridgeDOMException(
					"Failed to construct 'IntersectionObserver': rootMargin must be specified in pixels or percent.",
					'SyntaxError',
				);
			}
			const num = Number(s.slice(start, end));
			parsed.push({ value: num === 0 ? 0 : num, unit: unit as 'px' | '%' });
		}
		if (parsed.length === 0) {
			throw createBridgeDOMException(
				"Failed to construct 'IntersectionObserver': rootMargin must be specified in pixels or percent.",
				'SyntaxError',
			);
		}
		if (parsed.length === 1) {
			return [parsed[0], parsed[0], parsed[0], parsed[0]];
		}
		if (parsed.length === 2) {
			return [parsed[0], parsed[1], parsed[0], parsed[1]];
		}
		if (parsed.length === 3) {
			return [parsed[0], parsed[1], parsed[2], parsed[1]];
		}
		return [parsed[0], parsed[1], parsed[2], parsed[3]];
	};

	const formatBridgeRootMargin = (
		margins: [
			BridgeMarginSpec,
			BridgeMarginSpec,
			BridgeMarginSpec,
			BridgeMarginSpec,
		],
	): string =>
		`${margins[0].value}${margins[0].unit} ${margins[1].value}${margins[1].unit} ${margins[2].value}${margins[2].unit} ${margins[3].value}${margins[3].unit}`;

	class BridgeIntersectionObserver {
		readonly root: VirtualElement | VirtualDocument | null;
		readonly rootMargin: string;
		readonly thresholds: readonly number[];
		private readonly _margins: [
			BridgeMarginSpec,
			BridgeMarginSpec,
			BridgeMarginSpec,
			BridgeMarginSpec,
		];
		private readonly callback: (
			entries: IntersectionObserverEntryLike[],
			observer: BridgeIntersectionObserver,
		) => void;
		private readonly targets = new Set<VirtualElement>();
		private readonly lastStates = new WeakMap<
			VirtualElement,
			{
				intersecting: boolean;
				ratio: number;
				measured: boolean;
				areaZero: boolean;
			}
		>();
		private readonly pendingInitialTimers = new Map<
			VirtualElement,
			ReturnType<typeof setTimeout>
		>();
		private pendingInitialTargets = new Set<VirtualElement>();
		private pendingInitialTargetsSpare = new Set<VirtualElement>();
		private initialDeliverTimer: ReturnType<typeof setTimeout> | null = null;
		private pendingFlushTimer: ReturnType<typeof setTimeout> | null = null;
		private pending: IntersectionObserverEntryLike[] = [];
		private rootObserved = false;

		constructor(
			callback: (
				entries: IntersectionObserverEntryLike[],
				observer: BridgeIntersectionObserver,
			) => void,
			init: IntersectionObserverInitLike = {},
		) {
			if (typeof callback !== 'function') {
				throw new TypeError(
					'IntersectionObserver requires a callback function',
				);
			}
			const opts = init ?? {};
			this.callback = callback;
			this.root = opts.root ?? null;
			this._margins = parseBridgeRootMargin(opts.rootMargin ?? '0px');
			this.rootMargin = formatBridgeRootMargin(this._margins);
			const rawThreshold = opts.threshold ?? 0;
			let normalizedThresholds: number[];
			if (Array.isArray(rawThreshold)) {
				const len = rawThreshold.length;
				normalizedThresholds = len === 0 ? [0] : new Array<number>(len);
				let sorted = true;
				let prev = -1;
				for (let i = 0; i < len; i++) {
					const num = Number(rawThreshold[i]);
					if (!Number.isFinite(num) || num < 0 || num > 1) {
						throw new RangeError(
							"Failed to construct 'IntersectionObserver': Threshold values must be numbers between 0 and 1.",
						);
					}
					if (num < prev) sorted = false;
					prev = num;
					normalizedThresholds[i] = num;
				}
				if (!sorted && normalizedThresholds.length > 1) {
					normalizedThresholds.sort((a, b) => a - b);
				}
			} else {
				const num = Number(rawThreshold);
				if (!Number.isFinite(num) || num < 0 || num > 1) {
					throw new RangeError(
						"Failed to construct 'IntersectionObserver': Threshold values must be numbers between 0 and 1.",
					);
				}
				normalizedThresholds = [num];
			}
			this.thresholds = Object.freeze(normalizedThresholds);
		}

		private computeEntry(
			el: VirtualElement,
			geomOverride?: VirtualGeometryMetrics | null,
			rootBoundsOverride?: VirtualDOMRect,
		): BridgeIntersectionObserverEntry {
			const hasMeasuredGeom =
				geomOverride !== undefined
					? geomOverride !== null
					: doc._readGeometry(el.nodeId) !== null;
			const boundingClientRect =
				geomOverride !== undefined && geomOverride !== null
					? {
							x: geomOverride.x,
							y: geomOverride.y,
							width: geomOverride.width,
							height: geomOverride.height,
							top: geomOverride.y,
							left: geomOverride.x,
							right: geomOverride.x + geomOverride.width,
							bottom: geomOverride.y + geomOverride.height,
						}
					: el.getBoundingClientRect();
			let rootBounds = rootBoundsOverride;
			if (!rootBounds) {
				const baseRootBounds =
					this.root instanceof VirtualElement
						? this.root.getBoundingClientRect()
						: makeViewportRect(viewportWidth, viewportHeight);
				rootBounds = baseRootBounds;
				const [topSpec, rightSpec, bottomSpec, leftSpec] = this._margins;
				if (
					topSpec.value !== 0 ||
					rightSpec.value !== 0 ||
					bottomSpec.value !== 0 ||
					leftSpec.value !== 0
				) {
					const mTop =
						topSpec.unit === '%'
							? (topSpec.value / 100) * baseRootBounds.height
							: topSpec.value;
					const mRight =
						rightSpec.unit === '%'
							? (rightSpec.value / 100) * baseRootBounds.width
							: rightSpec.value;
					const mBottom =
						bottomSpec.unit === '%'
							? (bottomSpec.value / 100) * baseRootBounds.height
							: bottomSpec.value;
					const mLeft =
						leftSpec.unit === '%'
							? (leftSpec.value / 100) * baseRootBounds.width
							: leftSpec.value;
					const left = baseRootBounds.left - mLeft;
					const top = baseRootBounds.top - mTop;
					const right = baseRootBounds.right + mRight;
					const bottom = baseRootBounds.bottom + mBottom;
					const width = Math.max(0, right - left);
					const height = Math.max(0, bottom - top);
					rootBounds = {
						x: left,
						y: top,
						left,
						top,
						right: left + width,
						bottom: top + height,
						width,
						height,
					};
				}
			}
			const intersectionRect = intersectRects(boundingClientRect, rootBounds);
			const area = boundingClientRect.width * boundingClientRect.height;
			const interArea = intersectionRect.width * intersectionRect.height;
			const hasElementRoot = this.root instanceof VirtualElement;
			let rootContainsEl = !hasElementRoot;
			if (hasElementRoot) {
				const rootEl = this.root as VirtualElement;
				let cur: VirtualNode | null = el;
				while (cur) {
					if (cur === rootEl) {
						rootContainsEl = true;
						break;
					}
					if (cur.parentNode) {
						cur = cur.parentNode;
					} else if (cur instanceof VirtualShadowRoot) {
						cur = cur.host;
					} else {
						cur = null;
					}
				}
			}
			const isIntersecting =
				el.isConnected &&
				(area > 0
					? interArea > 0
					: !hasMeasuredGeom
						? !options.onObserveLayout &&
							rootContainsEl &&
							!isHiddenInDomTree(el) &&
							rootBounds.width > 0 &&
							rootBounds.height > 0
						: rootContainsEl &&
							!isHiddenInDomTree(el) &&
							boundingClientRect.right >= rootBounds.left &&
							boundingClientRect.left <= rootBounds.right &&
							boundingClientRect.bottom >= rootBounds.top &&
							boundingClientRect.top <= rootBounds.bottom);
			const intersectionRatio =
				area > 0 ? Math.min(1, interArea / area) : isIntersecting ? 1 : 0;

			return new BridgeIntersectionObserverEntry({
				target: el,
				boundingClientRect,
				intersectionRect,
				rootBounds,
				isIntersecting,
				intersectionRatio,
				time: perfNow(),
			});
		}

		private retainRootLayout(): void {
			if (
				!this.rootObserved &&
				this.root instanceof VirtualElement &&
				this.root.nodeId > 0
			) {
				this.rootObserved = true;
				const prev = observedResizeNodeCounts.get(this.root.nodeId) ?? 0;
				observedResizeNodeCounts.set(this.root.nodeId, prev + 1);
				if (prev === 0) {
					options.onObserveLayout?.(this.root.nodeId, true);
				}
			}
		}

		private releaseRootLayout(): void {
			if (
				this.rootObserved &&
				this.root instanceof VirtualElement &&
				this.root.nodeId > 0
			) {
				this.rootObserved = false;
				const prev = observedResizeNodeCounts.get(this.root.nodeId) ?? 0;
				if (prev <= 1) {
					observedResizeNodeCounts.delete(this.root.nodeId);
					options.onObserveLayout?.(this.root.nodeId, false);
				} else {
					observedResizeNodeCounts.set(this.root.nodeId, prev - 1);
				}
			}
		}

		private enqueuePending(entries: IntersectionObserverEntryLike[]): void {
			if (entries.length === 0) return;
			for (let i = 0; i < entries.length; i++) {
				this.pending.push(entries[i]);
			}
			if (this.pendingFlushTimer === null) {
				this.pendingFlushTimer = setTimeout(() => {
					this.flushPending();
				}, 0);
				if (
					typeof (this.pendingFlushTimer as unknown as { unref?: () => void })
						.unref === 'function'
				) {
					(this.pendingFlushTimer as unknown as { unref: () => void }).unref();
				}
			}
		}

		private flushPending(): void {
			if (this.pendingFlushTimer !== null) {
				clearTimeout(this.pendingFlushTimer);
				this.pendingFlushTimer = null;
			}
			if (disposed || this.pending.length === 0) return;
			const batch = this.pending;
			this.pending = [];
			try {
				this.callback(batch, this);
			} catch {
				// Isolate IntersectionObserver callback errors.
			}
		}

		private deliverInitialFallback(el: VirtualElement): void {
			if (disposed || !this.targets.has(el) || this.lastStates.has(el)) return;
			const geomNow = doc._readGeometry(el.nodeId);
			const measuredNow = geomNow !== null;
			const entry = this.computeEntry(el, geomNow);
			const areaZero =
				entry.boundingClientRect.width * entry.boundingClientRect.height <= 0;
			this.lastStates.set(el, {
				intersecting: entry.isIntersecting,
				ratio: entry.intersectionRatio,
				measured: measuredNow,
				areaZero,
			});
			this.pending.push(entry);
			this.flushPending();
		}

		private flushInitialDeliveries(): void {
			this.initialDeliverTimer = null;
			if (disposed || this.pendingInitialTargets.size === 0) return;
			const batch = this.pendingInitialTargets;
			this.pendingInitialTargets = this.pendingInitialTargetsSpare;
			this.pendingInitialTargetsSpare = batch;
			const rootMeasuredNow =
				!(this.root instanceof VirtualElement) ||
				doc._readGeometry(this.root.nodeId) !== null;
			const delivered: BridgeIntersectionObserverEntry[] = [];
			let cachedRootBounds: VirtualDOMRect | undefined;
			for (const el of batch) {
				if (!this.targets.has(el) || this.lastStates.has(el)) continue;
				const timer = this.pendingInitialTimers.get(el);
				if (timer !== undefined) {
					clearTimeout(timer);
					this.pendingInitialTimers.delete(el);
				}
				const geomNow = doc._readGeometry(el.nodeId);
				const measuredNow = geomNow !== null;
				if ((!measuredNow || !rootMeasuredNow) && options.onObserveLayout) {
					// Wait for the next host LAYOUT_SYNC flush (which calls
					// _checkChanges and clears this timer) before falling back to
					// an unmeasured 0x0 entry after 500ms.
					const fallback = setTimeout(() => {
						this.pendingInitialTimers.delete(el);
						this.deliverInitialFallback(el);
					}, 500);
					if (
						typeof (fallback as unknown as { unref?: () => void }).unref ===
						'function'
					) {
						(fallback as unknown as { unref: () => void }).unref();
					}
					this.pendingInitialTimers.set(el, fallback);
					continue;
				}
				const entry = this.computeEntry(el, geomNow, cachedRootBounds);
				cachedRootBounds = entry.rootBounds;
				const areaZero =
					entry.boundingClientRect.width * entry.boundingClientRect.height <= 0;
				this.lastStates.set(el, {
					intersecting: entry.isIntersecting,
					ratio: entry.intersectionRatio,
					measured: measuredNow,
					areaZero,
				});
				delivered.push(entry);
			}
			batch.clear();
			if (delivered.length > 0) {
				for (let i = 0; i < delivered.length; i++) {
					this.pending.push(delivered[i]);
				}
				this.flushPending();
			}
		}

		observe(el: VirtualElement): void {
			if (!el || !(el instanceof VirtualElement)) return;
			this.retainRootLayout();
			const added = !this.targets.has(el);
			if (!added) return;
			this.targets.add(el);
			if (el.nodeId > 0) {
				const prev = observedResizeNodeCounts.get(el.nodeId) ?? 0;
				observedResizeNodeCounts.set(el.nodeId, prev + 1);
				if (prev === 0) {
					options.onObserveLayout?.(el.nodeId, true);
				}
			}
			activeIntersectionObservers.add(this);
			ensureObserverPollTimer();
			// Per W3C IntersectionObserver, initial observations are delivered
			// asynchronously in a rendering task (macrotask), never in a
			// microtask, even when host LAYOUT_SYNC has already populated
			// geometry (e.g. YouTube /watch #related cards 0..3).
			this.pendingInitialTargets.add(el);
			if (this.initialDeliverTimer === null) {
				this.initialDeliverTimer = setTimeout(() => {
					this.flushInitialDeliveries();
				}, 0);
				if (
					typeof (this.initialDeliverTimer as unknown as { unref?: () => void })
						.unref === 'function'
				) {
					(
						this.initialDeliverTimer as unknown as { unref: () => void }
					).unref();
				}
			}
		}

		_checkChanges(): void {
			if (disposed || this.targets.size === 0) return;
			const changed: BridgeIntersectionObserverEntry[] = [];
			const crossesThreshold = (
				prevRatio: number,
				nextRatio: number,
			): boolean => {
				for (const t of this.thresholds) {
					if (
						(prevRatio < t && nextRatio >= t) ||
						(prevRatio >= t && nextRatio < t)
					) {
						return true;
					}
					if (t === 0 && (prevRatio === 0) !== (nextRatio === 0)) {
						return true;
					}
				}
				return false;
			};
			const rootMeasured =
				!(this.root instanceof VirtualElement) ||
				doc._readGeometry(this.root.nodeId) !== null;
			let cachedRootBounds: VirtualDOMRect | undefined;
			for (const el of this.targets) {
				const geom = doc._readGeometry(el.nodeId);
				const measured = geom !== null;
				const prev = this.lastStates.get(el);
				if (!prev && this.pendingInitialTargets.has(el)) {
					continue;
				}
				if (
					!prev &&
					this.pendingInitialTimers.has(el) &&
					(!measured || !rootMeasured)
				) {
					continue;
				}
				const entry = this.computeEntry(el, geom, cachedRootBounds);
				cachedRootBounds = entry.rootBounds;
				const areaZero =
					entry.boundingClientRect.width * entry.boundingClientRect.height <= 0;
				const becameMeasured = Boolean(prev && !prev.measured && measured);
				const becameNonZero = Boolean(prev && prev.areaZero && !areaZero);
				if (
					!prev ||
					becameMeasured ||
					becameNonZero ||
					prev.intersecting !== entry.isIntersecting ||
					crossesThreshold(prev.ratio, entry.intersectionRatio)
				) {
					const timer = this.pendingInitialTimers.get(el);
					if (timer !== undefined) {
						clearTimeout(timer);
						this.pendingInitialTimers.delete(el);
					}
					this.lastStates.set(el, {
						intersecting: entry.isIntersecting,
						ratio: entry.intersectionRatio,
						measured,
						areaZero,
					});
					changed.push(entry);
				}
			}
			if (changed.length > 0) {
				this.enqueuePending(changed);
			}
		}

		unobserve(el: VirtualElement): void {
			this.pendingInitialTargets.delete(el);
			if (
				this.pendingInitialTargets.size === 0 &&
				this.initialDeliverTimer !== null
			) {
				clearTimeout(this.initialDeliverTimer);
				this.initialDeliverTimer = null;
			}
			const timer = this.pendingInitialTimers.get(el);
			if (timer !== undefined) {
				clearTimeout(timer);
				this.pendingInitialTimers.delete(el);
			}
			if (this.targets.delete(el) && el.nodeId > 0) {
				const prev = observedResizeNodeCounts.get(el.nodeId) ?? 0;
				if (prev <= 1) {
					observedResizeNodeCounts.delete(el.nodeId);
					options.onObserveLayout?.(el.nodeId, false);
				} else {
					observedResizeNodeCounts.set(el.nodeId, prev - 1);
				}
			}
			this.lastStates.delete(el);
			if (this.targets.size === 0) {
				activeIntersectionObservers.delete(this);
				maybeStopObserverPollTimer();
			}
		}

		disconnect(): void {
			if (this.initialDeliverTimer !== null) {
				clearTimeout(this.initialDeliverTimer);
				this.initialDeliverTimer = null;
			}
			if (this.pendingFlushTimer !== null) {
				clearTimeout(this.pendingFlushTimer);
				this.pendingFlushTimer = null;
			}
			this.pendingInitialTargets.clear();
			for (const timer of this.pendingInitialTimers.values()) {
				clearTimeout(timer);
			}
			this.pendingInitialTimers.clear();
			for (const el of this.targets) {
				this.lastStates.delete(el);
				if (el.nodeId > 0) {
					const prev = observedResizeNodeCounts.get(el.nodeId) ?? 0;
					if (prev <= 1) {
						observedResizeNodeCounts.delete(el.nodeId);
						options.onObserveLayout?.(el.nodeId, false);
					} else {
						observedResizeNodeCounts.set(el.nodeId, prev - 1);
					}
				}
			}
			this.targets.clear();
			this.pending = [];
			this.releaseRootLayout();
			activeIntersectionObservers.delete(this);
			maybeStopObserverPollTimer();
		}

		takeRecords(): IntersectionObserverEntryLike[] {
			if (this.pendingFlushTimer !== null) {
				clearTimeout(this.pendingFlushTimer);
				this.pendingFlushTimer = null;
			}
			const out = this.pending;
			this.pending = [];
			return out;
		}
	}

	// --- BroadcastChannel ---
	class BridgeBroadcastChannel extends VirtualEventTarget {
		readonly name: string;
		onmessage: ((ev: VirtualEvent) => void) | null = null;
		onmessageerror: ((ev: VirtualEvent) => void) | null = null;
		private closed = false;

		constructor(name: string) {
			super();
			this.name = String(name);
			openBroadcastChannels.add(this);
		}

		postMessage(data: unknown): void {
			if (this.closed) {
				throw createBridgeDOMException(
					'BroadcastChannel is closed',
					'InvalidStateError',
				);
			}
			const cloned = safeClone(data);
			options.onBroadcast?.(this.name, cloned);
			for (const peer of openBroadcastChannels) {
				if (peer !== this && peer.name === this.name && !peer.closed) {
					const peerPayload = safeClone(cloned);
					queueMicrotask(() => {
						if (!disposed && !peer.closed) {
							peer._deliver(peerPayload);
						}
					});
				}
			}
		}

		/** @internal */
		_deliver(data: unknown): void {
			const ev = createMessageEvent('message', data, currentOrigin);
			if (typeof this.onmessage === 'function') {
				this.onmessage.call(this, ev);
			}
			this.dispatchEvent(ev);
		}

		close(): void {
			if (this.closed) return;
			this.closed = true;
			openBroadcastChannels.delete(this);
		}
	}

	// --- DOM node & element constructor hierarchy ---
	class BridgeWindow extends VirtualEventTarget {
		override addEventListener(
			...args: Parameters<VirtualEventTarget['addEventListener']>
		): void {
			const recv =
				this === undefined || this === null || (this as unknown) === globalThis
					? windowEvents
					: this;
			VirtualEventTarget.prototype.addEventListener.apply(recv, args);
		}

		override removeEventListener(
			...args: Parameters<VirtualEventTarget['removeEventListener']>
		): void {
			const recv =
				this === undefined || this === null || (this as unknown) === globalThis
					? windowEvents
					: this;
			VirtualEventTarget.prototype.removeEventListener.apply(recv, args);
		}

		override dispatchEvent(event: VirtualEvent): boolean {
			const recv =
				this === undefined || this === null || (this as unknown) === globalThis
					? windowEvents
					: this;
			return VirtualEventTarget.prototype.dispatchEvent.call(recv, event);
		}

		static [Symbol.hasInstance](instance: unknown): boolean {
			if (this === BridgeWindow) {
				return (
					instance === windowProxy ||
					instance === target ||
					Function.prototype[Symbol.hasInstance].call(this, instance)
				);
			}
			return Function.prototype[Symbol.hasInstance].call(this, instance);
		}
	}

	// WHATWG HTML 7.2.2.3 named access on Window (WindowProperties) so scripts
	// like lego.com's `window.__INITIAL_PROPS__` resolve light-DOM element ids
	// without shadowing BridgeWindow/EventTarget/Object prototype members.
	const windowPropertiesBase = Object.create(VirtualEventTarget.prototype);
	const lookupWindowNamedProp = (prop: string): unknown => {
		if (!prop || prop.startsWith('__vdom_') || prop.startsWith('__stomp_')) {
			return undefined;
		}
		const matches = doc._getIdMatches(prop);
		if (matches && matches.length > 0) {
			return matches.length === 1
				? matches[0]
				: attachCollectionItemMethods(matches.slice(), true);
		}
		return undefined;
	};
	const nodeProc = (
		globalThis as { process?: { versions?: { node?: string } } }
	).process;
	const isNodeRuntime =
		typeof nodeProc === 'object' &&
		nodeProc !== null &&
		typeof nodeProc.versions?.node === 'string';
	if (typeof Proxy === 'function' && !isNodeRuntime) {
		Object.setPrototypeOf(
			BridgeWindow.prototype,
			new Proxy(windowPropertiesBase, {
				get(t, prop, receiver) {
					if (typeof prop === 'string' && !(prop in t)) {
						const named = lookupWindowNamedProp(prop);
						if (named !== undefined) return named;
					}
					return Reflect.get(t, prop, receiver);
				},
				has(t, prop) {
					if (Reflect.has(t, prop)) return true;
					return (
						typeof prop === 'string' &&
						lookupWindowNamedProp(prop) !== undefined
					);
				},
				getOwnPropertyDescriptor(t, prop) {
					const own = Reflect.getOwnPropertyDescriptor(t, prop);
					if (own) return own;
					if (typeof prop === 'string' && !(prop in t)) {
						const named = lookupWindowNamedProp(prop);
						if (named !== undefined) {
							return {
								value: named,
								writable: true,
								enumerable: false,
								configurable: true,
							};
						}
					}
					return undefined;
				},
			}),
		);
	} else {
		// V8 node:vm zeroes context intrinsics (JSON, Object, Array) when a
		// contextified sandbox inherits from a Proxy prototype.
		Object.setPrototypeOf(BridgeWindow.prototype, windowPropertiesBase);
	}

	class BridgeHTMLDocument extends VirtualDocument {
		static override parseHTMLUnsafe(html: string): VirtualDocument {
			const parsed = VirtualDocument.parseHTMLUnsafe(html);
			parsed._inertParentDoc = doc;
			enhanceSubDocument?.(parsed);
			return parsed;
		}

		static [Symbol.hasInstance](instance: unknown): boolean {
			if (this === BridgeHTMLDocument) {
				return instance instanceof VirtualDocument;
			}
			return Function.prototype[Symbol.hasInstance].call(this, instance);
		}
	}

	class BridgeCharacterData extends VirtualNode {
		readonly nodeType: number = NODE_TYPE.TEXT_NODE;
		readonly nodeName: string = '#text';
		data: string;

		constructor(
			ownerDocument?: VirtualDocument | null,
			nodeId?: number,
			data = '',
		) {
			const targetDoc = ownerDocument ?? doc;
			super(
				targetDoc,
				nodeId !== undefined ? nodeId : targetDoc._allocateNodeId(),
			);
			this.data = String(data);
		}

		get length(): number {
			return this.data.length;
		}

		get previousElementSibling(): VirtualElement | null {
			let cur = this._prevSibling;
			while (cur) {
				if (cur instanceof VirtualElement) return cur;
				cur = cur._prevSibling;
			}
			return null;
		}

		get nextElementSibling(): VirtualElement | null {
			let cur = this._nextSibling;
			while (cur) {
				if (cur instanceof VirtualElement) return cur;
				cur = cur._nextSibling;
			}
			return null;
		}

		/** @internal */
		override _getTextContent(): string {
			return this.data;
		}

		/** @internal */
		override _setTextContent(value: string): void {
			this.data = String(value);
		}

		substringData(offset: number, count: number): string {
			return this.data.slice(offset, offset + count);
		}

		appendData(data: string): void {
			this.data += String(data);
		}

		insertData(offset: number, data: string): void {
			this.data =
				this.data.slice(0, offset) + String(data) + this.data.slice(offset);
		}

		deleteData(offset: number, count: number): void {
			this.data = this.data.slice(0, offset) + this.data.slice(offset + count);
		}

		replaceData(offset: number, count: number, data: string): void {
			this.data =
				this.data.slice(0, offset) +
				String(data) +
				this.data.slice(offset + count);
		}

		cloneNode(_deep?: boolean): VirtualNode {
			return new BridgeCharacterData(this.ownerDocument, undefined, this.data);
		}

		static [Symbol.hasInstance](instance: unknown): boolean {
			if (this === BridgeCharacterData) {
				return (
					instance instanceof VirtualText ||
					instance instanceof VirtualComment ||
					Function.prototype[Symbol.hasInstance].call(this, instance)
				);
			}
			return Function.prototype[Symbol.hasInstance].call(this, instance);
		}
	}

	class BridgeProcessingInstruction extends BridgeCharacterData {
		override readonly nodeType = 7;
		override readonly nodeName: string;
		readonly target: string;

		constructor(
			targetName = '',
			data = '',
			ownerDocument?: VirtualDocument | null,
			nodeId?: number,
		) {
			super(ownerDocument, nodeId, data);
			this.target = String(targetName);
			this.nodeName = this.target;
		}

		override cloneNode(_deep?: boolean): VirtualNode {
			return new BridgeProcessingInstruction(
				this.target,
				this.data,
				this.ownerDocument,
			);
		}
	}

	class BridgeDocumentType extends VirtualNode {
		readonly nodeType = 10;
		readonly nodeName: string;
		readonly name: string;
		readonly publicId: string;
		readonly systemId: string;

		constructor(
			name = 'html',
			publicId = '',
			systemId = '',
			ownerDocument?: VirtualDocument | null,
			nodeId?: number,
		) {
			const targetDoc = ownerDocument ?? doc;
			super(
				targetDoc,
				nodeId !== undefined ? nodeId : targetDoc._allocateNodeId(),
			);
			this.name = String(name);
			this.nodeName = this.name;
			this.publicId = String(publicId);
			this.systemId = String(systemId);
		}

		/** @internal */
		override _getTextContent(): string {
			return '';
		}

		/** @internal */
		override _setTextContent(_value: string): void {
			// DocumentType.textContent setter is a no-op per DOM spec.
		}

		cloneNode(_deep?: boolean): VirtualNode {
			return new BridgeDocumentType(
				this.name,
				this.publicId,
				this.systemId,
				this.ownerDocument,
			);
		}
	}

	class BridgeCDATASection extends VirtualText {
		override readonly nodeType = 4 as never;
		override readonly nodeName = '#cdata-section' as never;

		constructor(
			ownerDocument?: VirtualDocument | null,
			nodeId?: number,
			data = '',
		) {
			const targetDoc = ownerDocument ?? doc;
			super(
				targetDoc,
				nodeId !== undefined ? nodeId : targetDoc._allocateNodeId(),
				String(data),
			);
		}

		override cloneNode(_deep?: boolean): BridgeCDATASection {
			return new BridgeCDATASection(this.ownerDocument, undefined, this.data);
		}
	}

	class BridgeHTMLElement extends VirtualHTMLElement {
		constructor(
			ownerDocument?: VirtualDocument,
			nodeId?: number,
			tagName?: string,
		) {
			if (
				ownerDocument === undefined &&
				nodeId === undefined &&
				tagName === undefined &&
				pendingCustomElementStack.length > 0
			) {
				const pending = pendingCustomElementStack.pop()!;
				try {
					const proto = (new.target as { prototype?: object } | undefined)
						?.prototype;
					if (proto && typeof proto === 'object') {
						Object.setPrototypeOf(pending, proto);
					}
				} catch {
					// Keep existing prototype if setPrototypeOf fails.
				}
				if (!upgradingElements.has(pending)) {
					upgradedElements.add(pending);
				}
				return pending as unknown as BridgeHTMLElement;
			}
			const targetDoc = ownerDocument ?? doc;
			const registeredTag =
				tagName === undefined
					? customElementTagByCtor.get(
							new.target as unknown as CustomElementConstructorLike,
						)
					: undefined;
			const resolvedTag = tagName ?? registeredTag ?? 'div';
			const resolvedId =
				nodeId !== undefined ? nodeId : targetDoc._allocateNodeId();
			super(targetDoc, resolvedId, resolvedTag);
			if (nodeId === undefined) {
				targetDoc._registerConstructedElement(this);
			}
			if (registeredTag) {
				upgradedElements.add(this);
				targetDoc._notifyCustomElementDefined(this);
			}
		}

		attachInternals(): BridgeElementInternals {
			if (elementInternalsByElement.has(this)) {
				throw createBridgeDOMException(
					'ElementInternals for the specified element was already attached.',
					'NotSupportedError',
				);
			}
			const internals = new BridgeElementInternals(this);
			elementInternalsByElement.set(this, internals);
			return internals;
		}

		override cloneNode(deep = false): VirtualElement {
			return VirtualElement.prototype.cloneNode.call(this, deep);
		}

		static [Symbol.hasInstance](instance: unknown): boolean {
			if (this === BridgeHTMLElement) {
				return instance instanceof VirtualElement;
			}
			return Function.prototype[Symbol.hasInstance].call(this, instance);
		}
	}

	const copyProtoDescriptors = (srcProto: object, destProto: object): void => {
		const descs = Object.getOwnPropertyDescriptors(srcProto);
		for (const key in descs) {
			if (!Object.prototype.hasOwnProperty.call(descs, key)) continue;
			if (key === 'constructor' || key === 'cloneNode') continue;
			if (!Object.getOwnPropertyDescriptor(destProto, key)) {
				Object.defineProperty(destProto, key, descs[key]);
			}
		}
	};

	const handleAnchorActivate = (anchor: VirtualElement): void => {
		const rawHref = anchor.getAttribute('href');
		if (rawHref === null) return;
		const trimmed = rawHref.trim();
		if (startsWithJavascriptScheme(trimmed)) return;

		const baseUri = getBaseUri();
		const resolvedUrl = parseUrlSafe(trimmed || baseUri, baseUri);
		const currentParsed = parseUrlSafe(currentUrl);
		const isHashOnly =
			trimmed.startsWith('#') ||
			(trimmed.includes('#') &&
				resolvedUrl.origin === currentParsed.origin &&
				resolvedUrl.pathname === currentParsed.pathname &&
				resolvedUrl.search === currentParsed.search);
		if (isHashOnly) {
			locationObj.hash = resolvedUrl.hash;
			return;
		}

		const rawTarget = (anchor.getAttribute('target') ?? '').trim();
		const targetAttr =
			rawTarget === '' ||
			rawTarget === '_self' ||
			rawTarget === '_blank' ||
			rawTarget === '_top' ||
			rawTarget === '_parent'
				? rawTarget
				: rawTarget.toLowerCase();
		const rawRel = anchor.getAttribute('rel') ?? '';
		let noreferrer = false;
		let noopener = targetAttr === '_blank';
		if (rawRel.length >= 8) {
			if (rawRel === 'noopener') {
				noopener = true;
			} else if (
				rawRel === 'noreferrer' ||
				rawRel === 'noopener noreferrer' ||
				rawRel === 'noreferrer noopener'
			) {
				noreferrer = true;
				noopener = true;
			} else {
				const lowerRel = rawRel.toLowerCase();
				noreferrer = hasBridgeRelToken(lowerRel, 'noreferrer');
				if (
					noreferrer ||
					(!noopener && hasBridgeRelToken(lowerRel, 'noopener'))
				)
					noopener = true;
			}
		}
		if (targetAttr === '_blank') {
			options.onOpen?.({
				url: resolvedUrl.href,
				target: '_blank',
				features: '',
				noopener,
				noreferrer,
			});
			return;
		}
		if (
			rawTarget &&
			targetAttr !== '_self' &&
			targetAttr !== '_top' &&
			targetAttr !== '_parent'
		) {
			const namedIframe = findNamedChildIframe(rawTarget);
			if (namedIframe) {
				namedIframe.setAttribute('src', resolvedUrl.href);
				return;
			}
			if (options.onOpen) {
				options.onOpen({
					url: resolvedUrl.href,
					target: rawTarget,
					features: '',
					noopener,
					noreferrer,
				});
				return;
			}
		}
		options.onNavigate?.(resolvedUrl.href, {
			method: 'GET',
			target: rawTarget || undefined,
		});
	};

	const findNamedChildIframe = (rawTarget: string): VirtualElement | null => {
		if (!rawTarget) return null;
		const frames = doc.getElementsByTagName('iframe');
		for (let i = 0; i < frames.length; i++) {
			const candidate = frames[i];
			if (candidate.getAttribute('name') === rawTarget) {
				return candidate;
			}
		}
		return null;
	};

	const handleFormSubmission = (
		form: VirtualElement,
		submitter: VirtualElement | null,
	): void => {
		if (options.onFormSubmit) {
			options.onFormSubmit(form, submitter);
			return;
		}
		const sub = serializeFormSubmission(form, submitter, getBaseUri());
		if (sub.method === 'dialog') {
			let cur: VirtualElement | null = form.parentElement;
			while (cur) {
				if (cur.localName === 'dialog') {
					const closeFn = (cur as unknown as { close?: () => void }).close;
					if (typeof closeFn === 'function') closeFn.call(cur);
					else cur.removeAttribute('open');
					break;
				}
				cur = cur.parentElement;
			}
			return;
		}
		const rawTarget = sub.target.trim();
		const targetLower = rawTarget.toLowerCase();
		if (targetLower === '_blank') {
			const rawRel = form.getAttribute('rel') ?? '';
			let noreferrer = false;
			if (rawRel) {
				noreferrer = hasBridgeRelToken(rawRel.toLowerCase(), 'noreferrer');
			}
			const noopener = true;
			options.onOpen?.({
				url: sub.finalUrl,
				target: '_blank',
				features: '',
				noopener,
				noreferrer,
			});
			return;
		}
		const subMethod = sub.method === 'post' ? 'POST' : 'GET';
		if (
			rawTarget &&
			targetLower !== '_self' &&
			targetLower !== '_top' &&
			targetLower !== '_parent'
		) {
			const namedIframe = findNamedChildIframe(rawTarget);
			if (namedIframe) {
				if (subMethod === 'GET' && !sub.body) {
					namedIframe.setAttribute('src', sub.finalUrl);
					return;
				}
				options.onNavigate?.(sub.finalUrl, {
					method: subMethod,
					body: sub.body,
					contentType: sub.contentType,
					target: rawTarget,
					targetNodeId: namedIframe.nodeId,
				});
				return;
			}
			if (options.onOpen && subMethod === 'GET' && !sub.body) {
				options.onOpen({
					url: sub.finalUrl,
					target: rawTarget,
					features: '',
					noopener: false,
					noreferrer: false,
				});
				return;
			}
		}
		options.onNavigate?.(sub.finalUrl, {
			method: subMethod,
			body: sub.body,
			contentType: sub.contentType,
			target: rawTarget || undefined,
		});
	};

	setDocumentAnchorHook(doc, handleAnchorActivate);
	setDocumentFormSubmitHook(doc, handleFormSubmission);

	const makeTagElementCtor = (tagOrTags: string | readonly string[]) => {
		const isArr = Array.isArray(tagOrTags);
		const primaryTag = isArr ? tagOrTags[0] : tagOrTags;
		const tagSet = isArr && tagOrTags.length > 1 ? new Set(tagOrTags) : null;
		class TagElement extends BridgeHTMLElement {
			constructor(ownerDocument?: VirtualDocument, nodeId?: number) {
				super(ownerDocument ?? doc, nodeId ?? -1, primaryTag);
			}

			static [Symbol.hasInstance](instance: unknown): boolean {
				if (this === TagElement) {
					if (!(instance instanceof VirtualElement)) return false;
					return tagSet
						? tagSet.has(instance.localName)
						: instance.localName === primaryTag;
				}
				return Function.prototype[Symbol.hasInstance].call(this, instance);
			}
		}
		return TagElement;
	};

	const BridgeHTMLHtmlElement = makeTagElementCtor('html');
	const BridgeHTMLHeadElement = makeTagElementCtor('head');
	const BridgeHTMLBodyElement = makeTagElementCtor('body');
	const BridgeHTMLDivElement = makeTagElementCtor('div');
	const BridgeHTMLSpanElement = makeTagElementCtor('span');
	const BridgeHTMLParagraphElement = makeTagElementCtor('p');
	const BridgeHTMLButtonElement = makeTagElementCtor('button');
	copyProtoDescriptors(
		VirtualHTMLButtonElement.prototype,
		BridgeHTMLButtonElement.prototype,
	);
	const BridgeHTMLImageElement = makeTagElementCtor('img');
	copyProtoDescriptors(
		VirtualHTMLImageElement.prototype,
		BridgeHTMLImageElement.prototype,
	);
	const decodeDataUrlBytes = (
		dataUrl: string,
	): { bytes: Uint8Array; contentType: string } | null => {
		const comma = dataUrl.indexOf(',');
		if (comma < 0) return null;
		const header = dataUrl.slice(5, comma);
		const payload = dataUrl.slice(comma + 1);
		const isBase64 = isBase64DataUrlHeader(header);
		const semi = header.indexOf(';');
		const contentType =
			(semi === -1 ? header : header.slice(0, semi)).trim() ||
			'application/octet-stream';
		try {
			if (isBase64) {
				const bin = atob(payload);
				const NodeBuf = (
					globalThis as {
						Buffer?: {
							from(s: string, enc: string): Uint8Array;
						};
					}
				).Buffer;
				if (NodeBuf) {
					const buf = NodeBuf.from(bin, 'latin1');
					return {
						bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
						contentType,
					};
				}
				const len = bin.length;
				const bytes = new Uint8Array(len);
				for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
				return { bytes, contentType };
			}
			const decoded = payload.includes('%')
				? decodeURIComponent(payload)
				: payload;
			const bytes = encodeBridgeAsciiOrUtf8(decoded);
			return { bytes, contentType };
		} catch {
			return null;
		}
	};
	const sniffImageDimensions = (
		bytes: Uint8Array,
		contentType: string,
	): { width: number; height: number } | null => {
		const len = bytes.byteLength;
		// PNG: 8-byte signature + IHDR chunk (width at 16, height at 20).
		if (
			len >= 24 &&
			bytes[0] === 0x89 &&
			bytes[1] === 0x50 &&
			bytes[2] === 0x4e &&
			bytes[3] === 0x47 &&
			bytes[4] === 0x0d &&
			bytes[5] === 0x0a &&
			bytes[6] === 0x1a &&
			bytes[7] === 0x0a
		) {
			const width =
				((bytes[16] << 24) |
					(bytes[17] << 16) |
					(bytes[18] << 8) |
					bytes[19]) >>>
				0;
			const height =
				((bytes[20] << 24) |
					(bytes[21] << 16) |
					(bytes[22] << 8) |
					bytes[23]) >>>
				0;
			if (width > 0 && height > 0) return { width, height };
		}
		// GIF: GIF87a / GIF89a, little-endian uint16 width at 6, height at 8.
		if (
			len >= 10 &&
			bytes[0] === 0x47 &&
			bytes[1] === 0x49 &&
			bytes[2] === 0x46 &&
			bytes[3] === 0x38
		) {
			const width = bytes[6] | (bytes[7] << 8);
			const height = bytes[8] | (bytes[9] << 8);
			if (width > 0 && height > 0) return { width, height };
		}
		// JPEG: walk markers until SOF.
		if (len >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
			let offset = 2;
			while (offset + 4 < len) {
				if (bytes[offset] !== 0xff) {
					offset++;
					continue;
				}
				while (offset < len && bytes[offset] === 0xff) offset++;
				if (offset >= len) break;
				const marker = bytes[offset++];
				if (marker === 0xd9 || marker === 0xda) break;
				if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
				if (offset + 2 > len) break;
				const segLen = (bytes[offset] << 8) | bytes[offset + 1];
				if (segLen < 2 || offset + segLen > len) break;
				const isSof =
					(marker >= 0xc0 && marker <= 0xc3) ||
					(marker >= 0xc5 && marker <= 0xc7) ||
					(marker >= 0xc9 && marker <= 0xcb) ||
					(marker >= 0xcd && marker <= 0xcf);
				if (isSof && offset + 7 < len) {
					const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
					const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
					if (width > 0 && height > 0) return { width, height };
					break;
				}
				offset += segLen;
			}
		}
		// WebP: RIFF....WEBP
		if (
			len >= 30 &&
			bytes[0] === 0x52 &&
			bytes[1] === 0x49 &&
			bytes[2] === 0x46 &&
			bytes[3] === 0x46 &&
			bytes[8] === 0x57 &&
			bytes[9] === 0x45 &&
			bytes[10] === 0x42 &&
			bytes[11] === 0x50
		) {
			const c0 = bytes[12];
			const c1 = bytes[13];
			const c2 = bytes[14];
			const c3 = bytes[15];
			if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
				// VP8X
				const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
				const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
				if (width > 0 && height > 0) return { width, height };
			} else if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
				// VP8
				const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
				const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
				if (width > 0 && height > 0) return { width, height };
			} else if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c) {
				// VP8L
				const bits =
					(bytes[21] |
						(bytes[22] << 8) |
						(bytes[23] << 16) |
						(bytes[24] << 24)) >>>
					0;
				const width = (bits & 0x3fff) + 1;
				const height = ((bits >> 14) & 0x3fff) + 1;
				if (width > 0 && height > 0) return { width, height };
			}
		}
		// SVG
		const isSvgType =
			contentType === 'image/svg+xml' ||
			(contentType.length >= 3 && contentType.toLowerCase().includes('svg'));
		const maybeXmlStart =
			len > 4 &&
			(bytes[0] === 0x3c ||
				bytes[0] === 0x20 ||
				bytes[0] === 0x0a ||
				bytes[0] === 0x09 ||
				bytes[0] === 0x0d ||
				bytes[0] === 0xef);
		if (isSvgType || maybeXmlStart) {
			try {
				const text = sharedUtf8Decoder.decode(
					bytes.subarray(0, Math.min(len, 4096)),
				);
				if (isSvgType || BRIDGE_SVG_TAG_RE.test(text)) {
					const wMatch = BRIDGE_SVG_W_ATTR_RE.exec(text);
					const hMatch = BRIDGE_SVG_H_ATTR_RE.exec(text);
					if (wMatch && hMatch) {
						const width = Math.max(1, Math.round(Number(wMatch[1])));
						const height = Math.max(1, Math.round(Number(hMatch[1])));
						if (Number.isFinite(width) && Number.isFinite(height)) {
							return { width, height };
						}
					}
					const vbMatch =
						/\bviewBox\s*=\s*["']\s*[\d.+-]+[\s,]+[\d.+-]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(
							text,
						);
					if (vbMatch) {
						const width = Math.max(1, Math.round(Number(vbMatch[1])));
						const height = Math.max(1, Math.round(Number(vbMatch[2])));
						if (Number.isFinite(width) && Number.isFinite(height)) {
							return { width, height };
						}
					}
					return { width: 300, height: 150 };
				}
			} catch {
				// Ignore decode errors.
			}
		}
		return null;
	};
	const resolveImageUrl = (raw: string): string => {
		const len = raw.length;
		if (len > 0 && raw.charCodeAt(0) === 47) {
			if (len === 1 || raw.charCodeAt(1) !== 47) {
				let clean = true;
				for (let i = 1; i < len; i++) {
					const c = raw.charCodeAt(i);
					if (
						c <= 32 ||
						c >= 127 ||
						c === 34 ||
						c === 60 ||
						c === 62 ||
						c === 92 ||
						c === 96 ||
						c === 123 ||
						c === 125
					) {
						clean = false;
						break;
					}
					if (
						c === 46 &&
						raw.charCodeAt(i - 1) === 47 &&
						(i + 1 === len ||
							raw.charCodeAt(i + 1) === 47 ||
							raw.charCodeAt(i + 1) === 63 ||
							raw.charCodeAt(i + 1) === 35 ||
							(raw.charCodeAt(i + 1) === 46 &&
								(i + 2 === len ||
									raw.charCodeAt(i + 2) === 47 ||
									raw.charCodeAt(i + 2) === 63 ||
									raw.charCodeAt(i + 2) === 35)))
					) {
						clean = false;
						break;
					}
				}
				if (clean) {
					const origin = fastCanonicalOrigin(currentUrl);
					if (origin !== null) return origin + raw;
				}
			}
		}
		try {
			return new URL(raw, currentUrl).href;
		} catch {
			return raw;
		}
	};
	const startImageLoad = (el: VirtualElement, rawSrc: string): void => {
		hostImageSyncedStates.delete(el);
		let state = imageLoadStates.get(el);
		if (!state) {
			state = {
				gen: 0,
				naturalWidth: 0,
				naturalHeight: 0,
				complete: true,
				currentSrc: '',
				bitmap: null,
				decodePromise: null,
			};
			imageLoadStates.set(el, state);
		}
		const gen = ++state.gen;
		const closeOldBitmap = (): void => {
			if (state!.bitmap) {
				ownedImageBitmaps.delete(state!.bitmap);
				try {
					state!.bitmap.close();
				} catch {
					// Ignore close errors.
				}
				state!.bitmap = null;
			}
			(el as unknown as Record<string, unknown>)._imageBitmap = null;
		};
		const trimmed = rawSrc.trim();
		if (!trimmed) {
			closeOldBitmap();
			state.naturalWidth = 0;
			state.naturalHeight = 0;
			state.complete = true;
			state.currentSrc = '';
			state.decodePromise = null;
			(el as unknown as Record<string, unknown>)._naturalWidth = 0;
			(el as unknown as Record<string, unknown>)._naturalHeight = 0;
			return;
		}
		let resolvedUrl = trimmed;
		const tc0 = trimmed.charCodeAt(0);
		if (
			!(
				(tc0 === 100 && trimmed.startsWith('data:')) ||
				(tc0 === 98 && trimmed.startsWith('blob:'))
			) &&
			currentUrl &&
			currentUrl !== 'about:blank'
		) {
			resolvedUrl = resolveImageUrl(trimmed);
		}
		closeOldBitmap();
		state.complete = false;
		state.naturalWidth = 0;
		state.naturalHeight = 0;
		state.currentSrc = '';
		(el as unknown as Record<string, unknown>)._naturalWidth = 0;
		(el as unknown as Record<string, unknown>)._naturalHeight = 0;

		const rc0 = resolvedUrl.charCodeAt(0);
		const isData = rc0 === 100 && resolvedUrl.startsWith('data:');
		const isBlob = rc0 === 98 && resolvedUrl.startsWith('blob:');
		if (!isData && !isBlob && !options.binaryFetchFn && !options.fetchFn) {
			state.decodePromise = null;
			return;
		}

		const runLoad = async (): Promise<void> => {
			let bytes: Uint8Array | null = null;
			let contentType = '';
			let finalUrl = resolvedUrl;
			let blobObj: Blob | null = null;

			if (isData) {
				const decoded = decodeDataUrlBytes(resolvedUrl);
				if (!decoded) {
					throw new Error('Invalid data URL');
				}
				bytes = decoded.bytes;
				contentType = decoded.contentType;
			} else if (isBlob) {
				const found = objectUrlBlobs.get(resolvedUrl);
				if (!found) {
					throw new Error('Unknown blob URL');
				}
				blobObj = found;
				contentType = found.type || '';
				if (typeof found.arrayBuffer === 'function') {
					bytes = new Uint8Array(await found.arrayBuffer());
				}
			} else if (options.binaryFetchFn) {
				const crossOriginAttr = el.getAttribute('crossorigin');
				const res = await options.binaryFetchFn(resolvedUrl, {
					method: 'GET',
					dest: 'image',
					mode: crossOriginAttr !== null ? 'cors' : 'no-cors',
				});
				if (res.status < 200 || res.status >= 400) {
					throw new Error(`HTTP ${res.status}`);
				}
				finalUrl = res.url || resolvedUrl;
				const resHeaders = res.headers;
				if (resHeaders) {
					for (const k in resHeaders) {
						if (
							Object.prototype.hasOwnProperty.call(resHeaders, k) &&
							k.length === 12 &&
							(k === 'content-type' || k.toLowerCase() === 'content-type')
						) {
							contentType = String(resHeaders[k]);
							break;
						}
					}
				}
				bytes =
					res.body instanceof Uint8Array
						? res.body
						: new Uint8Array(res.body ?? 0);
			} else if (options.fetchFn) {
				const res = await options.fetchFn(resolvedUrl);
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				finalUrl = res.url || resolvedUrl;
				contentType = res.headers?.get?.('content-type') ?? '';
				if (typeof res.arrayBuffer === 'function') {
					bytes = new Uint8Array(await res.arrayBuffer());
				} else {
					const text = await res.text();
					bytes = encodeBridgeAsciiOrUtf8(text);
				}
			}

			if (disposed || state!.gen !== gen) return;

			let bitmap: ImageBitmap | null = null;
			let width = 0;
			let height = 0;
			let isSvg = contentType.includes('svg');
			if (!isSvg && contentType.length >= 3) {
				const ctLen = contentType.length - 2;
				for (let ci = 0; ci < ctLen; ci++) {
					if (
						(contentType.charCodeAt(ci) | 32) === 115 &&
						(contentType.charCodeAt(ci + 1) | 32) === 118 &&
						(contentType.charCodeAt(ci + 2) | 32) === 103
					) {
						isSvg = true;
						break;
					}
				}
			}
			const sniffed = bytes ? sniffImageDimensions(bytes, contentType) : null;
			if (sniffed) {
				width = sniffed.width;
				height = sniffed.height;
			}

			if (
				!isSvg &&
				typeof globalThis.createImageBitmap === 'function' &&
				(blobObj || (bytes && typeof Blob === 'function'))
			) {
				try {
					const sourceBlob =
						blobObj ??
						new Blob(
							[
								bytes!.buffer.slice(
									bytes!.byteOffset,
									bytes!.byteOffset + bytes!.byteLength,
								) as ArrayBuffer,
							],
							{ type: contentType || 'application/octet-stream' },
						);
					const decodedBitmap = await globalThis.createImageBitmap(sourceBlob);
					if (disposed || state!.gen !== gen) {
						try {
							decodedBitmap.close();
						} catch {
							// Ignore close errors.
						}
						return;
					}
					bitmap = decodedBitmap;
					if (width === 0 || height === 0) {
						width = decodedBitmap.width;
						height = decodedBitmap.height;
					}
				} catch {
					bitmap = null;
				}
			}

			if (width === 0 || height === 0) {
				if (
					typeof globalThis.createImageBitmap !== 'function' &&
					bytes &&
					bytes.byteLength > 0 &&
					(!contentType ||
						(contentType.length >= 6 &&
							(contentType.charCodeAt(0) | 32) === 105 &&
							(contentType.charCodeAt(1) | 32) === 109 &&
							(contentType.charCodeAt(2) | 32) === 97 &&
							(contentType.charCodeAt(3) | 32) === 103 &&
							(contentType.charCodeAt(4) | 32) === 101 &&
							contentType.charCodeAt(5) === 47))
				) {
					width = 1;
					height = 1;
				} else {
					throw new Error('Failed to decode image');
				}
			}

			if (disposed || state!.gen !== gen) {
				if (bitmap) {
					try {
						bitmap.close();
					} catch {
						// Ignore close errors.
					}
				}
				return;
			}

			closeOldBitmap();
			if (bitmap) {
				state!.bitmap = bitmap;
				ownedImageBitmaps.add(bitmap);
				(el as unknown as Record<string, unknown>)._imageBitmap = bitmap;
			}
			state!.naturalWidth = width;
			state!.naturalHeight = height;
			state!.complete = true;
			state!.currentSrc = finalUrl;
			(el as unknown as Record<string, unknown>)._naturalWidth = width;
			(el as unknown as Record<string, unknown>)._naturalHeight = height;
			el.dispatchEvent(
				new VirtualEvent('load', { bubbles: false, cancelable: false }),
			);
		};

		const decodePromise = runLoad().catch((err) => {
			if (!disposed && state!.gen === gen) {
				closeOldBitmap();
				state!.naturalWidth = 0;
				state!.naturalHeight = 0;
				state!.complete = true;
				state!.currentSrc = '';
				(el as unknown as Record<string, unknown>)._naturalWidth = 0;
				(el as unknown as Record<string, unknown>)._naturalHeight = 0;
				el.dispatchEvent(
					new VirtualEvent('error', { bubbles: false, cancelable: false }),
				);
			}
			throw err;
		});
		// Prevent unhandledRejection when guest does not call img.decode().
		void decodePromise.catch(() => {});
		state.decodePromise = decodePromise;
	};
	Object.defineProperties(BridgeHTMLImageElement.prototype, {
		src: {
			configurable: true,
			enumerable: true,
			get(this: VirtualElement): string {
				const raw = this.getAttribute('src');
				if (raw === null) return '';
				const rc0 = raw.charCodeAt(0);
				if (
					(rc0 === 100 && raw.startsWith('data:')) ||
					(rc0 === 98 && raw.startsWith('blob:')) ||
					!currentUrl ||
					currentUrl === 'about:blank'
				) {
					return raw;
				}
				return resolveImageUrl(raw);
			},
			set(this: VirtualElement, value: string) {
				const str = String(value);
				VirtualElement.prototype.setAttribute.call(this, 'src', str);
				startImageLoad(this, str);
			},
		},
		currentSrc: {
			configurable: true,
			enumerable: true,
			get(this: VirtualElement): string {
				const state = imageLoadStates.get(this);
				if (state?.currentSrc) return state.currentSrc;
				return (this as unknown as { src: string }).src;
			},
		},
		naturalWidth: {
			configurable: true,
			enumerable: true,
			get(this: VirtualElement): number {
				const state = imageLoadStates.get(this);
				if (state) return state.naturalWidth;
				return (
					(this as unknown as { _naturalWidth?: number })._naturalWidth ?? 0
				);
			},
		},
		naturalHeight: {
			configurable: true,
			enumerable: true,
			get(this: VirtualElement): number {
				const state = imageLoadStates.get(this);
				if (state) return state.naturalHeight;
				return (
					(this as unknown as { _naturalHeight?: number })._naturalHeight ?? 0
				);
			},
		},
		width: {
			configurable: true,
			enumerable: true,
			get(this: VirtualElement): number {
				if (this.isConnected) {
					const geom = doc._readGeometry(this.nodeId);
					if (geom && (geom.width > 0 || geom.height > 0)) {
						return Math.round(geom.width);
					}
				}
				const attr = this.getAttribute('width');
				if (attr !== null) {
					const trimmed = attr.trim();
					if (trimmed !== '') {
						const n = Number(trimmed);
						if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
					}
				}
				return (this as unknown as { naturalWidth: number }).naturalWidth;
			},
			set(this: VirtualElement, value: number) {
				const raw = Number(value);
				const n = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
				this.setAttribute('width', String(n));
			},
		},
		height: {
			configurable: true,
			enumerable: true,
			get(this: VirtualElement): number {
				if (this.isConnected) {
					const geom = doc._readGeometry(this.nodeId);
					if (geom && (geom.width > 0 || geom.height > 0)) {
						return Math.round(geom.height);
					}
				}
				const attr = this.getAttribute('height');
				if (attr !== null) {
					const trimmed = attr.trim();
					if (trimmed !== '') {
						const n = Number(trimmed);
						if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
					}
				}
				return (this as unknown as { naturalHeight: number }).naturalHeight;
			},
			set(this: VirtualElement, value: number) {
				const raw = Number(value);
				const n = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
				this.setAttribute('height', String(n));
			},
		},
		complete: {
			configurable: true,
			enumerable: true,
			get(this: VirtualElement): boolean {
				const state = imageLoadStates.get(this);
				if (state) return state.complete;
				const hasSource =
					(this.getAttribute('src') ?? '').length > 0 ||
					(this.getAttribute('srcset') ?? '').length > 0;
				if (!hasSource) return true;
				return (
					((this as unknown as { _naturalWidth?: number })._naturalWidth ?? 0) >
						0 &&
					((this as unknown as { _naturalHeight?: number })._naturalHeight ??
						0) > 0
				);
			},
		},
		srcset: {
			configurable: true,
			enumerable: true,
			get(this: VirtualElement): string {
				return this.getAttribute('srcset') ?? '';
			},
			set(this: VirtualElement, value: string) {
				const str = String(value);
				VirtualElement.prototype.setAttribute.call(this, 'srcset', str);
				if (!(this.getAttribute('src') ?? '').trim()) {
					const firstCandidate = firstSrcsetCandidate(str);
					if (firstCandidate) {
						startImageLoad(this, firstCandidate);
					}
				}
			},
		},
		setAttribute: {
			configurable: true,
			writable: true,
			enumerable: true,
			value: markNative(function setAttribute(
				this: VirtualElement,
				name: string,
				value: string,
			): void {
				const str = String(value);
				VirtualElement.prototype.setAttribute.call(this, name, str);
				const rawName = typeof name === 'string' ? name : String(name);
				const nlen = rawName.length;
				if (nlen === 3) {
					if (
						rawName === 'src' ||
						((rawName.charCodeAt(0) | 32) === 115 &&
							rawName.toLowerCase() === 'src')
					) {
						startImageLoad(this, str);
					}
				} else if (
					nlen === 6 &&
					(rawName === 'srcset' ||
						((rawName.charCodeAt(0) | 32) === 115 &&
							rawName.toLowerCase() === 'srcset')) &&
					!(this.getAttribute('src') ?? '').trim()
				) {
					const firstCandidate = firstSrcsetCandidate(str);
					if (firstCandidate) {
						startImageLoad(this, firstCandidate);
					}
				}
			}, 'setAttribute'),
		},
		removeAttribute: {
			configurable: true,
			writable: true,
			enumerable: true,
			value: markNative(function removeAttribute(
				this: VirtualElement,
				name: string,
			): void {
				VirtualElement.prototype.removeAttribute.call(this, name);
				const rawName = typeof name === 'string' ? name : String(name);
				const nlen = rawName.length;
				let isSrc = false;
				let isSrcset = false;
				if (nlen === 3) {
					isSrc =
						rawName === 'src' ||
						((rawName.charCodeAt(0) | 32) === 115 &&
							rawName.toLowerCase() === 'src');
				} else if (nlen === 6) {
					isSrcset =
						rawName === 'srcset' ||
						((rawName.charCodeAt(0) | 32) === 115 &&
							rawName.toLowerCase() === 'srcset');
				}
				if (!isSrc && !isSrcset) return;
				const remainingSrc = (this.getAttribute('src') ?? '').trim();
				if (isSrcset && remainingSrc) return;
				if (isSrc && !remainingSrc) {
					const srcset = this.getAttribute('srcset') ?? '';
					const firstCandidate = firstSrcsetCandidate(srcset);
					if (firstCandidate) {
						startImageLoad(this, firstCandidate);
						return;
					}
				}
				hostImageSyncedStates.delete(this);
				let state = imageLoadStates.get(this);
				if (!state) {
					state = {
						gen: 0,
						naturalWidth: 0,
						naturalHeight: 0,
						complete: false,
						currentSrc: '',
						bitmap: null,
						decodePromise: null,
					};
					imageLoadStates.set(this, state);
				} else {
					state.gen++;
					if (state.bitmap) {
						ownedImageBitmaps.delete(state.bitmap);
						try {
							state.bitmap.close();
						} catch {
							// Ignore close errors.
						}
						state.bitmap = null;
					}
					(this as unknown as Record<string, unknown>)._imageBitmap = null;
					state.naturalWidth = 0;
					state.naturalHeight = 0;
					state.complete = false;
					state.currentSrc = '';
					state.decodePromise = null;
				}
				(this as unknown as Record<string, unknown>)._naturalWidth = 0;
				(this as unknown as Record<string, unknown>)._naturalHeight = 0;
			}, 'removeAttribute'),
		},
		decode: {
			configurable: true,
			writable: true,
			enumerable: true,
			value: markNative(function decode(this: VirtualElement): Promise<void> {
				const state = imageLoadStates.get(this);
				if (state?.decodePromise) {
					return state.decodePromise.then(() => undefined);
				}
				return Promise.resolve();
			}, 'decode'),
		},
	});
	const BridgeHTMLLinkElement = makeTagElementCtor('link');
	copyProtoDescriptors(
		VirtualHTMLLinkElement.prototype,
		BridgeHTMLLinkElement.prototype,
	);
	const BridgeHTMLStyleElement = makeTagElementCtor('style');
	copyProtoDescriptors(
		VirtualHTMLStyleElement.prototype,
		BridgeHTMLStyleElement.prototype,
	);
	const BridgeHTMLMetaElement = makeTagElementCtor('meta');
	copyProtoDescriptors(
		VirtualHTMLMetaElement.prototype,
		BridgeHTMLMetaElement.prototype,
	);
	const BridgeHTMLTitleElement = makeTagElementCtor('title');
	const BridgeHTMLSelectElement = makeTagElementCtor('select');
	copyProtoDescriptors(
		VirtualHTMLSelectElement.prototype,
		BridgeHTMLSelectElement.prototype,
	);
	const BridgeHTMLOptionBase = makeTagElementCtor('option');
	copyProtoDescriptors(
		VirtualHTMLOptionElement.prototype,
		BridgeHTMLOptionBase.prototype,
	);
	class BridgeHTMLOptionElement extends BridgeHTMLOptionBase {
		get text(): string {
			return (this.textContent ?? '').trim();
		}

		set text(v: string) {
			this.textContent = v === undefined || v === null ? '' : String(v);
		}

		get value(): string {
			const attr = this.getAttribute('value');
			return attr !== null ? attr : this.text;
		}

		set value(v: string) {
			this.setAttribute(
				'value',
				v === undefined || v === null ? '' : String(v),
			);
		}

		static [Symbol.hasInstance](instance: unknown): boolean {
			if (this === BridgeHTMLOptionElement) {
				return (
					instance instanceof VirtualElement && instance.localName === 'option'
				);
			}
			return Function.prototype[Symbol.hasInstance].call(this, instance);
		}
	}
	const BridgeHTMLTextAreaElement = makeTagElementCtor('textarea');
	copyProtoDescriptors(
		VirtualHTMLTextAreaElement.prototype,
		BridgeHTMLTextAreaElement.prototype,
	);
	const BridgeHTMLTableElement = makeTagElementCtor('table');
	copyProtoDescriptors(
		VirtualHTMLTableElement.prototype,
		BridgeHTMLTableElement.prototype,
	);
	const BridgeHTMLUListElement = makeTagElementCtor('ul');
	const BridgeHTMLOListElement = makeTagElementCtor('ol');
	const BridgeHTMLLIElement = makeTagElementCtor('li');
	const BridgeHTMLSlotElement = makeTagElementCtor('slot');
	copyProtoDescriptors(
		VirtualHTMLSlotElement.prototype,
		BridgeHTMLSlotElement.prototype,
	);
	const BridgeHTMLDialogElement = makeTagElementCtor('dialog');
	copyProtoDescriptors(
		VirtualHTMLDialogElement.prototype,
		BridgeHTMLDialogElement.prototype,
	);
	const BridgeHTMLDetailsElement = makeTagElementCtor('details');
	copyProtoDescriptors(
		VirtualHTMLDetailsElement.prototype,
		BridgeHTMLDetailsElement.prototype,
	);
	const BridgeHTMLHeadingElement = makeTagElementCtor([
		'h1',
		'h2',
		'h3',
		'h4',
		'h5',
		'h6',
	]);
	const BridgeHTMLLabelElement = makeTagElementCtor('label');
	const BridgeHTMLUnknownElement = makeTagElementCtor('unknown');
	const BridgeHTMLInputElement = makeTagElementCtor('input');
	copyProtoDescriptors(
		VirtualHTMLInputElement.prototype,
		BridgeHTMLInputElement.prototype,
	);
	const BridgeHTMLAnchorElement = makeTagElementCtor('a');
	copyProtoDescriptors(
		VirtualHTMLAnchorElement.prototype,
		BridgeHTMLAnchorElement.prototype,
	);
	const BridgeHTMLFormElement = makeTagElementCtor('form');
	copyProtoDescriptors(
		VirtualHTMLFormElement.prototype,
		BridgeHTMLFormElement.prototype,
	);
	const BridgeHTMLScriptElement = makeTagElementCtor('script');
	copyProtoDescriptors(
		VirtualHTMLScriptElement.prototype,
		BridgeHTMLScriptElement.prototype,
	);
	class BridgeHTMLIFrameElement extends BridgeHTMLElement {
		constructor(ownerDocument?: VirtualDocument, nodeId?: number) {
			super(ownerDocument ?? doc, nodeId ?? -1, 'iframe');
		}

		get src(): string {
			const raw = this.getAttribute('src');
			return raw === null ? '' : parseUrlSafe(raw, currentUrl).href;
		}

		set src(value: string) {
			this.setAttribute('src', String(value));
		}

		get srcdoc(): string {
			return this.getAttribute('srcdoc') ?? '';
		}

		set srcdoc(value: string) {
			this.setAttribute('srcdoc', String(value));
		}

		get name(): string {
			return this.getAttribute('name') ?? '';
		}

		set name(value: string) {
			this.setAttribute('name', String(value));
		}

		get sandbox(): VirtualAttributeTokenList {
			let list = iframeSandboxLists.get(this);
			if (!list) {
				list = new VirtualAttributeTokenList(this, 'sandbox', SANDBOX_TOKENS);
				iframeSandboxLists.set(this, list);
			}
			return list;
		}

		set sandbox(value: string) {
			this.setAttribute('sandbox', String(value));
		}

		get allow(): string {
			return this.getAttribute('allow') ?? '';
		}

		set allow(value: string) {
			this.setAttribute('allow', String(value));
		}

		get width(): string {
			return this.getAttribute('width') ?? '';
		}

		set width(value: string) {
			this.setAttribute('width', String(value));
		}

		get height(): string {
			return this.getAttribute('height') ?? '';
		}

		set height(value: string) {
			this.setAttribute('height', String(value));
		}

		get loading(): string {
			const attr = this.getAttribute('loading');
			if (!attr || attr === 'eager') return 'eager';
			if (attr === 'lazy') return 'lazy';
			return attr.length === 4 && attr.toLowerCase() === 'lazy'
				? 'lazy'
				: 'eager';
		}

		set loading(value: string) {
			this.setAttribute('loading', String(value));
		}

		get referrerPolicy(): string {
			return this.getAttribute('referrerpolicy') ?? '';
		}

		set referrerPolicy(value: string) {
			this.setAttribute('referrerpolicy', String(value));
		}

		get allowFullscreen(): boolean {
			return this.hasAttribute('allowfullscreen');
		}

		set allowFullscreen(value: boolean) {
			if (value) {
				this.setAttribute('allowfullscreen', '');
			} else {
				this.removeAttribute('allowfullscreen');
			}
		}

		get contentDocument(): VirtualDocument | null {
			return getIFrameContentDocument(this);
		}

		get contentWindow(): unknown {
			return getIFrameContentWindow(this);
		}

		static [Symbol.hasInstance](instance: unknown): boolean {
			if (this === BridgeHTMLIFrameElement) {
				return (
					instance instanceof VirtualHTMLIFrameElement ||
					(instance instanceof VirtualElement &&
						instance.localName === 'iframe')
				);
			}
			return Function.prototype[Symbol.hasInstance].call(this, instance);
		}
	}

	let resolveWorkerCanvasCtor:
		| (() => (new (w?: number, h?: number) => VirtualHTMLCanvasElement) | null)
		| null = null;

	const parseCanvasAttrDim = (raw: string | null, fallback: number): number => {
		if (raw === null) return fallback;
		const parsed = Number.parseInt(raw, 10);
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
	};

	const syncCanvasBackingDimension = (
		el: VirtualElement,
		name: 'width' | 'height',
		newValue: string | null,
	): void => {
		const backing =
			canvasBackings.get(el) ??
			(resolveWorkerCanvasCtor?.() ? getCanvasBacking(el) : undefined);
		if (!backing) return;
		const fallback = name === 'width' ? 300 : 150;
		const nextDim = parseCanvasAttrDim(newValue, fallback);
		backing[name] = nextDim;
		const nativeOffscreen = (
			backing as VirtualHTMLCanvasElement & {
				getNativeOffscreen?: () => OffscreenCanvas | null;
			}
		).getNativeOffscreen?.();
		if (nativeOffscreen && nativeOffscreen[name] !== nextDim) {
			try {
				nativeOffscreen[name] = nextDim;
			} catch {
				// Ignore if offscreen cannot be resized.
			}
		}
	};

	const getCanvasBacking = (el: VirtualElement): VirtualHTMLCanvasElement => {
		let backing = canvasBackings.get(el);
		if (backing) {
			if (el.nodeId > 0) {
				(backing as VirtualHTMLCanvasElement & { nodeId?: number }).nodeId =
					el.nodeId;
			}
			return backing;
		}
		const Ctor = resolveWorkerCanvasCtor?.();
		if (!Ctor) {
			throw new TypeError('HTMLCanvasElement backing is not initialized');
		}
		const w = parseCanvasAttrDim(el.getAttribute('width'), 300);
		const h = parseCanvasAttrDim(el.getAttribute('height'), 150);
		backing = new Ctor(w, h);
		(backing as VirtualHTMLCanvasElement & { nodeId?: number }).nodeId =
			el.nodeId;
		canvasBackings.set(el, backing);
		canvasHostElementMap.set(backing, el);
		return backing;
	};

	class BridgeHTMLCanvasElement extends BridgeHTMLElement {
		constructor(ownerDocument?: VirtualDocument, nodeId?: number) {
			super(ownerDocument ?? doc, nodeId ?? -1, 'canvas');
		}

		override setAttribute(name: string, value: string): void {
			const key = name.toLowerCase();
			if (syncingCanvasAttr || (key !== 'width' && key !== 'height')) {
				super.setAttribute(name, value);
				return;
			}
			const strVal = String(value);
			const prev = this.getAttribute(key);
			super.setAttribute(name, strVal);
			if (prev !== strVal && this.ownerDocument !== doc) {
				syncCanvasBackingDimension(this, key, strVal);
			}
		}

		get width(): number {
			return getCanvasBacking(this).width;
		}

		set width(value: number) {
			const backing = getCanvasBacking(this);
			backing.width = value;
			syncingCanvasAttr = true;
			try {
				this.setAttribute('width', String(backing.width));
			} finally {
				syncingCanvasAttr = false;
			}
		}

		get height(): number {
			return getCanvasBacking(this).height;
		}

		set height(value: number) {
			const backing = getCanvasBacking(this);
			backing.height = value;
			syncingCanvasAttr = true;
			try {
				this.setAttribute('height', String(backing.height));
			} finally {
				syncingCanvasAttr = false;
			}
		}

		getContext(contextId: string, options?: unknown): unknown {
			return getCanvasBacking(this).getContext(
				contextId,
				options as Record<string, unknown> | undefined,
			);
		}

		toDataURL(type = 'image/png', quality?: number): string {
			return getCanvasBacking(this).toDataURL(type, quality);
		}

		toBlob(
			callback: (blob: Blob | null) => void,
			type = 'image/png',
			quality?: number,
		): void {
			getCanvasBacking(this).toBlob(callback, type, quality);
		}

		convertToBlob(options?: {
			type?: string;
			quality?: number;
		}): Promise<Blob> {
			return getCanvasBacking(this).convertToBlob(options);
		}

		transferToImageBitmap(): unknown {
			return getCanvasBacking(this).transferToImageBitmap();
		}

		transferControlToOffscreen(): unknown {
			return getCanvasBacking(this).transferControlToOffscreen();
		}

		getPixelBuffer(): Uint8ClampedArray {
			return getCanvasBacking(this).getPixelBuffer();
		}

		static [Symbol.hasInstance](instance: unknown): boolean {
			if (this === BridgeHTMLCanvasElement) {
				return (
					instance instanceof VirtualElement && instance.localName === 'canvas'
				);
			}
			return Function.prototype[Symbol.hasInstance].call(this, instance);
		}
	}
	const BridgeHTMLTemplateElement = makeTagElementCtor('template');
	copyProtoDescriptors(
		VirtualHTMLTemplateElement.prototype,
		BridgeHTMLTemplateElement.prototype,
	);
	const BridgeHTMLSourceElement = makeTagElementCtor('source');
	const BridgeHTMLTrackElement = makeTagElementCtor('track');
	const BridgeHTMLFieldSetElement = makeTagElementCtor('fieldset');
	const BridgeHTMLLegendElement = makeTagElementCtor('legend');
	const BridgeHTMLOptGroupElement = makeTagElementCtor('optgroup');
	const BridgeHTMLDataListElement = makeTagElementCtor('datalist');
	const BridgeHTMLProgressElement = makeTagElementCtor('progress');
	const BridgeHTMLMeterElement = makeTagElementCtor('meter');
	const BridgeHTMLOutputElement = makeTagElementCtor('output');
	const BridgeHTMLPreElement = makeTagElementCtor('pre');
	const BridgeHTMLQuoteElement = makeTagElementCtor(['q', 'blockquote']);
	const BridgeHTMLBRElement = makeTagElementCtor('br');
	const BridgeHTMLHRElement = makeTagElementCtor('hr');
	const BridgeHTMLModElement = makeTagElementCtor(['ins', 'del']);
	const BridgeHTMLTableRowElement = makeTagElementCtor('tr');
	const BridgeHTMLTableCellElement = makeTagElementCtor(['td', 'th']);
	const BridgeHTMLTableSectionElement = makeTagElementCtor([
		'tbody',
		'thead',
		'tfoot',
	]);
	const BridgeHTMLDListElement = makeTagElementCtor('dl');
	const BridgeHTMLMenuElement = makeTagElementCtor('menu');
	const BridgeHTMLBaseElement = makeTagElementCtor('base');
	const BridgeHTMLParamElement = makeTagElementCtor('param');
	const BridgeHTMLObjectElement = makeTagElementCtor('object');
	const BridgeHTMLEmbedElement = makeTagElementCtor('embed');
	const BridgeHTMLPictureElement = makeTagElementCtor('picture');
	const BridgeHTMLMapElement = makeTagElementCtor('map');
	const BridgeHTMLAreaElement = makeTagElementCtor('area');
	const BridgeHTMLTimeElement = makeTagElementCtor('time');
	const BridgeHTMLDataElement = makeTagElementCtor('data');

	class BridgeDOMParser {
		parseFromString(str: string, type: string): VirtualDocument {
			const mime = String(type ?? 'text/html')
				.trim()
				.toLowerCase();
			if (
				mime === 'image/svg+xml' ||
				mime === 'text/xml' ||
				mime === 'application/xml' ||
				mime === 'application/xhtml+xml'
			) {
				const xmlDoc = new VirtualDocument({ url: currentUrl });
				xmlDoc._inertParentDoc = doc;
				const rawXml = String(str);
				let xStart = 0;
				while (xStart < rawXml.length && rawXml.charCodeAt(xStart) <= 32)
					xStart++;
				const cleaned =
					xStart < rawXml.length && rawXml.charCodeAt(xStart) > 127
						? rawXml.replace(BRIDGE_XML_PROLOG_RE, '')
						: xStart + 5 <= rawXml.length &&
							  rawXml.charCodeAt(xStart) === 60 &&
							  rawXml.charCodeAt(xStart + 1) === 63 &&
							  (rawXml.charCodeAt(xStart + 2) === 120 ||
									rawXml.charCodeAt(xStart + 2) === 88) &&
							  (rawXml.charCodeAt(xStart + 3) === 109 ||
									rawXml.charCodeAt(xStart + 3) === 77) &&
							  (rawXml.charCodeAt(xStart + 4) === 108 ||
									rawXml.charCodeAt(xStart + 4) === 76)
							? rawXml.replace(BRIDGE_XML_PROLOG_RE, '')
							: rawXml;
				const frag = parseHTMLFragment(cleaned, xmlDoc);
				while (frag.firstChild) {
					const child = frag.firstChild;
					if (
						child.nodeType === 1 ||
						child.nodeType === 8 ||
						child.nodeType === 7
					) {
						xmlDoc.appendChild(child);
					} else {
						frag.removeChild(child);
					}
				}
				return enhanceSubDocument ? enhanceSubDocument(xmlDoc) : xmlDoc;
			}
			const parsed = parseHTMLDocument(String(str), currentUrl);
			parsed._inertParentDoc = doc;
			return enhanceSubDocument ? enhanceSubDocument(parsed) : parsed;
		}
	}

	// --- Window helpers ---
	const readCurrentScrollX = (): number => {
		const docEl = doc.documentElement;
		if (docEl && docEl._isScrollLeftDirty) return docEl.scrollLeft;
		return scrollX;
	};
	const readCurrentScrollY = (): number => {
		const docEl = doc.documentElement;
		if (docEl && docEl._isScrollTopDirty) return docEl.scrollTop;
		return scrollY;
	};
	const scrollTo = (
		xOrOpts: number | { left?: number; top?: number; behavior?: string } = 0,
		y = 0,
	): void => {
		let behavior: string | undefined;
		if (typeof xOrOpts === 'object' && xOrOpts !== null) {
			const rawLeft = xOrOpts.left;
			const rawTop = xOrOpts.top;
			const rawBehavior = xOrOpts.behavior;
			scrollX =
				typeof rawLeft === 'number' && Number.isFinite(rawLeft)
					? Math.max(0, rawLeft)
					: readCurrentScrollX();
			scrollY =
				typeof rawTop === 'number' && Number.isFinite(rawTop)
					? Math.max(0, rawTop)
					: readCurrentScrollY();
			if (typeof rawBehavior === 'string') {
				behavior = rawBehavior;
			}
		} else {
			const rawX = Number(xOrOpts);
			const rawY = Number(y);
			scrollX = Number.isFinite(rawX) ? Math.max(0, rawX) : 0;
			scrollY = Number.isFinite(rawY) ? Math.max(0, rawY) : 0;
		}
		const docEl = doc.documentElement;
		if (docEl) {
			docEl._setScrollLocal(scrollX, scrollY);
		}
		doc._onScrollTo?.(0, scrollX, scrollY, behavior);
	};

	const scrollBy = (
		xOrOpts: number | { left?: number; top?: number; behavior?: string } = 0,
		y = 0,
	): void => {
		const baseX = readCurrentScrollX();
		const baseY = readCurrentScrollY();
		let behavior: string | undefined;
		if (typeof xOrOpts === 'object' && xOrOpts !== null) {
			const rawLeft = Number(xOrOpts.left);
			const rawTop = Number(xOrOpts.top);
			const rawBehavior = xOrOpts.behavior;
			scrollX = Math.max(0, baseX + (Number.isFinite(rawLeft) ? rawLeft : 0));
			scrollY = Math.max(0, baseY + (Number.isFinite(rawTop) ? rawTop : 0));
			if (typeof rawBehavior === 'string') {
				behavior = rawBehavior;
			}
		} else {
			const rawX = Number(xOrOpts);
			const rawY = Number(y);
			scrollX = Math.max(0, baseX + (Number.isFinite(rawX) ? rawX : 0));
			scrollY = Math.max(0, baseY + (Number.isFinite(rawY) ? rawY : 0));
		}
		const docEl = doc.documentElement;
		if (docEl) {
			docEl._setScrollLocal(scrollX, scrollY);
		}
		doc._onScrollTo?.(0, scrollX, scrollY, behavior);
	};

	interface TrackedMediaQueryEntry {
		evalMatches: () => boolean;
		mql: {
			media: string;
			readonly matches: boolean;
			onchange: ((ev: VirtualEvent) => void) | null;
		};
		mqlEvents: VirtualEventTarget;
		lastMatches: boolean;
	}
	const trackedMediaQueries = new Set<TrackedMediaQueryEntry>();
	let cachedMediaEnv: MediaQueryEnv | null = null;
	const currentMediaEnv = () => {
		if (
			!cachedMediaEnv ||
			cachedMediaEnv.width !== viewportWidth ||
			cachedMediaEnv.height !== viewportHeight ||
			cachedMediaEnv.colorScheme !== colorScheme ||
			cachedMediaEnv.dpr !== devicePixelRatio
		) {
			// Replace with a new object on change so evaluateMediaQuery's WeakMap cache invalidates.
			cachedMediaEnv = {
				width: viewportWidth,
				height: viewportHeight,
				colorScheme,
				mediaType: 'screen',
				dpr: devicePixelRatio,
			};
		}
		return cachedMediaEnv;
	};

	const matchMedia = (query: string) => {
		const media = String(query);
		const mqlEvents = new VirtualEventTarget();
		const evalMatches = (): boolean =>
			evaluateMediaQuery(media, currentMediaEnv());
		let onchangeHandler: ((ev: VirtualEvent) => void) | null = null;
		const changeListeners = new Map<unknown, Set<boolean>>();
		const syncTracked = () => {
			if (changeListeners.size > 0 || onchangeHandler !== null) {
				if (!trackedMediaQueries.has(entry)) {
					entry.lastMatches = evalMatches();
					trackedMediaQueries.add(entry);
				}
			} else {
				trackedMediaQueries.delete(entry);
			}
		};
		const trackAdd = (
			type: string,
			listener: unknown,
			options?: Parameters<VirtualEventTarget['addEventListener']>[2],
		) => {
			if (type !== 'change' || !listener) return;
			const signal = typeof options === 'object' ? options?.signal : null;
			if (signal?.aborted) return;
			const capture =
				typeof options === 'boolean' ? options : Boolean(options?.capture);
			let caps = changeListeners.get(listener);
			if (!caps) {
				caps = new Set();
				changeListeners.set(listener, caps);
			}
			caps.add(capture);
			if (signal && typeof signal.addEventListener === 'function') {
				signal.addEventListener(
					'abort',
					() => {
						trackRemove('change', listener, capture);
					},
					{ once: true },
				);
			}
			syncTracked();
		};
		const trackRemove = (
			type: string,
			listener: unknown,
			options?: Parameters<VirtualEventTarget['removeEventListener']>[2],
		) => {
			if (type !== 'change' || !listener) return;
			const capture =
				typeof options === 'boolean' ? options : Boolean(options?.capture);
			const caps = changeListeners.get(listener);
			if (!caps) return;
			caps.delete(capture);
			if (caps.size === 0) {
				changeListeners.delete(listener);
			}
			syncTracked();
		};
		const mql = {
			media,
			get matches() {
				return evalMatches();
			},
			get onchange() {
				return onchangeHandler;
			},
			set onchange(fn: ((ev: VirtualEvent) => void) | null) {
				onchangeHandler = typeof fn === 'function' ? fn : null;
				syncTracked();
			},
			addEventListener(
				type: string,
				listener: Parameters<VirtualEventTarget['addEventListener']>[1],
				options?: Parameters<VirtualEventTarget['addEventListener']>[2],
			) {
				mqlEvents.addEventListener(type, listener, options);
				trackAdd(type, listener, options);
			},
			removeEventListener(
				type: string,
				listener: Parameters<VirtualEventTarget['removeEventListener']>[1],
				options?: Parameters<VirtualEventTarget['removeEventListener']>[2],
			) {
				mqlEvents.removeEventListener(type, listener, options);
				trackRemove(type, listener, options);
			},
			dispatchEvent: mqlEvents.dispatchEvent.bind(mqlEvents),
			addListener(fn: (ev: VirtualEvent) => void) {
				if (!fn) return;
				mqlEvents.addEventListener('change', fn);
				trackAdd('change', fn);
			},
			removeListener(fn: (ev: VirtualEvent) => void) {
				if (!fn) return;
				mqlEvents.removeEventListener('change', fn);
				trackRemove('change', fn);
			},
		};
		const entry: TrackedMediaQueryEntry = {
			evalMatches,
			mql,
			mqlEvents,
			lastMatches: evalMatches(),
		};
		markNativeObject(mql, 'MediaQueryList');
		return mql;
	};

	const getComputedStyle = (
		el: VirtualElement,
		_pseudoElt?: string | null,
	): unknown => {
		if (el instanceof VirtualElement) {
			return createComputedStyleProxy(styleEngine.getComputedStyle(el));
		}
		return createComputedStyleProxy({
			getPropertyValue: () => '',
			toObject: () => ({}),
		});
	};

	const postMessage = (
		data: unknown,
		targetOriginOrOptions:
			string | { targetOrigin?: string; transfer?: readonly unknown[] } = '*',
		transfer?: readonly unknown[],
	): void => {
		const targetOrigin =
			typeof targetOriginOrOptions === 'string'
				? targetOriginOrOptions
				: (targetOriginOrOptions?.targetOrigin ?? '*');
		const transferList = extractPostMessageTransfer(
			targetOriginOrOptions,
			transfer,
		);
		const ports = extractTransferredPorts(transferList);
		const cloned = safeClone(data);
		if (options.onPostMessage) {
			options.onPostMessage(cloned, targetOrigin, transferList);
			return;
		}
		const resolvedTarget =
			targetOrigin === '/'
				? currentOrigin
				: targetOrigin === '*'
					? '*'
					: parseUrlSafe(targetOrigin).origin;
		if (
			resolvedTarget === '*' ||
			targetOrigin === currentOrigin ||
			(resolvedTarget !== 'null' && resolvedTarget === currentOrigin)
		) {
			const senderView = options.getDefaultView
				? options.getDefaultView()
				: windowProxy;
			const ev = createMessageEvent(
				'message',
				cloned,
				currentOrigin,
				senderView,
				ports,
			);
			queueMicrotask(() => {
				if (!disposed) {
					windowEvents.dispatchEvent(ev);
				}
			});
		}
	};

	const screenOrientation = new BridgeScreenOrientation(() =>
		viewportWidth >= viewportHeight ? 'landscape-primary' : 'portrait-primary',
	);
	const hostScreen = options.screen;
	const screenObj = {
		get width() {
			return hostScreen?.width && hostScreen.width > 0
				? hostScreen.width
				: viewportWidth;
		},
		get height() {
			return hostScreen?.height && hostScreen.height > 0
				? hostScreen.height
				: viewportHeight;
		},
		get availWidth() {
			return hostScreen?.availWidth && hostScreen.availWidth > 0
				? hostScreen.availWidth
				: hostScreen?.width && hostScreen.width > 0
					? hostScreen.width
					: viewportWidth;
		},
		get availHeight() {
			return hostScreen?.availHeight && hostScreen.availHeight > 0
				? hostScreen.availHeight
				: hostScreen?.height && hostScreen.height > 0
					? hostScreen.height
					: viewportHeight;
		},
		colorDepth: hostScreen?.colorDepth ?? 24,
		pixelDepth: hostScreen?.pixelDepth ?? 24,
		orientation: screenOrientation,
	};
	markNativeObject(screenObj, 'Screen');

	const cryptoObj = createFallbackCrypto();
	markNativeObject(cryptoObj, 'Crypto');

	class BridgeURL extends URL {
		static createObjectURL(obj: unknown): string {
			if (!obj || typeof obj !== 'object') {
				throw new TypeError(
					"Failed to execute 'createObjectURL' on 'URL': Overload resolution failed.",
				);
			}
			const originPart =
				currentOrigin && currentOrigin !== 'null' ? currentOrigin : 'null';
			const uuid = cryptoObj.randomUUID();
			const blobUrl = `blob:${originPart}/${uuid}`;
			if (obj instanceof VirtualMediaSource) {
				return registerMediaSourceObjectUrl(obj, blobUrl);
			}
			if (
				typeof Blob !== 'undefined' &&
				!(obj instanceof Blob) &&
				typeof (obj as { arrayBuffer?: unknown }).arrayBuffer !== 'function' &&
				typeof (obj as { text?: unknown }).text !== 'function'
			) {
				throw new TypeError(
					"Failed to execute 'createObjectURL' on 'URL': Overload resolution failed.",
				);
			}
			if (!disposed) {
				objectUrlBlobs.set(blobUrl, obj as Blob);
			}
			return blobUrl;
		}

		static revokeObjectURL(url: string): void {
			objectUrlBlobs.delete(String(url));
		}

		static parse(url: string | URL, base?: string | URL): BridgeURL | null {
			try {
				return new BridgeURL(url, base);
			} catch {
				return null;
			}
		}
	}
	markNative(BridgeURL.createObjectURL, 'createObjectURL', 1);
	markNative(BridgeURL.revokeObjectURL, 'revokeObjectURL', 1);
	markNative(BridgeURL.parse, 'parse', 1);
	const urlProtoDescs = Object.getOwnPropertyDescriptors(URL.prototype);
	for (const key in urlProtoDescs) {
		if (!Object.prototype.hasOwnProperty.call(urlProtoDescs, key)) continue;
		if (
			key !== 'constructor' &&
			!Object.getOwnPropertyDescriptor(BridgeURL.prototype, key)
		) {
			Object.defineProperty(BridgeURL.prototype, key, urlProtoDescs[key]);
		}
	}

	const getOpenerProxy = (): Record<string, unknown> => {
		if (openerProxy) return openerProxy;
		openerProxy = createRestrictedWindowProxy({
			getCallerOrigin: () => currentOrigin,
			getTargetOrigin: () => 'null',
			isSameOrigin: () => false,
			getParent: () => openerProxy,
			getTop: () => openerProxy,
			getOpener: () => null,
			getLength: () => 0,
			isClosed: () => openerClosed,
			navigateFn: () => {},
			postMessageFn: (message, targetOriginOrOptions, transfer) => {
				const targetOriginArg =
					typeof targetOriginOrOptions === 'string'
						? targetOriginOrOptions
						: (targetOriginOrOptions?.targetOrigin ?? '*');
				const transferList = extractPostMessageTransfer(
					targetOriginOrOptions,
					transfer,
				);
				if (
					typeof targetOriginArg !== 'string' ||
					targetOriginArg.length === 0
				) {
					throw new DOMException(
						`Failed to execute 'postMessage': Invalid target origin '${String(targetOriginArg)}'.`,
						'SyntaxError',
					);
				}
				const resolvedTarget =
					targetOriginArg === '/'
						? currentOrigin
						: targetOriginArg === '*'
							? '*'
							: parseUrlSafe(targetOriginArg).origin;
				if (resolvedTarget !== '*' && resolvedTarget === 'null') {
					return;
				}
				const cloned = safeClone(message);
				options.onOpenerPostMessage?.(cloned, resolvedTarget, transferList);
			},
		});
		return openerProxy;
	};

	const openWindow = markNative(
		function open(
			url: string | URL = '',
			windowTarget = '_blank',
			features = '',
		): unknown {
			const rawUrl = url === undefined || url === null ? '' : String(url);
			const resolvedUrl = rawUrl
				? parseUrlSafe(rawUrl, currentUrl).href
				: 'about:blank';
			const targetStr =
				windowTarget === undefined ||
				windowTarget === null ||
				windowTarget === ''
					? '_blank'
					: String(windowTarget);
			const featuresStr =
				features === undefined || features === null ? '' : String(features);
			const featuresLower = featuresStr ? featuresStr.toLowerCase() : '';
			const noreferrer = featuresLower
				? hasWindowFeatureToken(featuresLower, 'noreferrer')
				: false;
			const noopener =
				noreferrer ||
				(featuresLower
					? hasWindowFeatureToken(featuresLower, 'noopener')
					: false);
			const popupId =
				noopener || noreferrer
					? undefined
					: `popup-${nextPopupSeq++}-${BRIDGE_ID_NONCE}${(++bridgeIdSeq).toString(36)}`;

			const openReq: WorkerOpenRequest = {
				url: resolvedUrl,
				target: targetStr,
				features: featuresStr,
				noopener,
				noreferrer,
			};
			if (popupId) {
				Object.defineProperty(openReq, 'popupId', {
					value: popupId,
					enumerable: false,
					configurable: true,
				});
			}
			options.onOpen?.(openReq);

			if (noopener || noreferrer) {
				return null;
			}

			let popupUrl = resolvedUrl;
			const getPopupOrigin = (): string =>
				popupUrl === 'about:blank'
					? currentOrigin
					: parseUrlSafe(popupUrl).origin || 'null';
			const isPopupSameOrigin = (): boolean => {
				if (popupUrl === 'about:blank') return true;
				const popupOrig = getPopupOrigin();
				return (
					currentOrigin !== 'null' &&
					popupOrig !== 'null' &&
					popupOrig === currentOrigin
				);
			};

			let popupClosed = false;
			let popupHandle: WorkerDomBridgeHandle | null = null;
			let popupTarget: Record<string, unknown> | null = null;

			const ensurePopupBridge = (): {
				handle: WorkerDomBridgeHandle;
				target: Record<string, unknown>;
			} => {
				if (popupHandle && popupTarget) {
					return { handle: popupHandle, target: popupTarget };
				}
				popupTarget = {};
				const popupDoc = new VirtualDocument({ url: popupUrl });
				if (isPopupSameOrigin()) {
					popupDoc._inertParentDoc = doc;
				}
				popupDoc.parseHTML(
					'<!doctype html><html><head></head><body></body></html>',
				);
				const popupStyle = new ScopedStyleEngine(
					`popup-${BRIDGE_ID_NONCE}${(++bridgeIdSeq).toString(36)}`,
				);
				popupHandle = installWorkerDomGlobals(popupTarget, {
					doc: popupDoc,
					styleEngine: popupStyle,
					url: popupUrl,
					origin: getPopupOrigin(),
					fetchFn: options.fetchFn,
					binaryFetchFn: options.binaryFetchFn,
					wsBridge: options.wsBridge,
					onOpen: options.onOpen,
					onDialog: options.onDialog,
					opener: windowProxy,
					parent: popupProxy,
					top: popupProxy,
					getDefaultView: () => popupProxy,
					onNavigate: (nextUrl) => {
						popupUrl = parseUrlSafe(nextUrl, popupUrl).href;
						popupHandle?.setUrl(popupUrl);
						if (popupHandle) {
							popupHandle.document._inertParentDoc = isPopupSameOrigin()
								? doc
								: null;
						}
						if (popupId) options.onPopupNavigate?.(popupId, popupUrl);
					},
					onClose: () => {
						popupClosed = true;
						if (popupId) options.onPopupClose?.(popupId);
					},
				});
				openedPopups.add(popupHandle);
				return { handle: popupHandle, target: popupTarget };
			};

			const popupProxy = createRestrictedWindowProxy({
				getCallerOrigin: () => currentOrigin,
				getTargetOrigin: getPopupOrigin,
				isSameOrigin: isPopupSameOrigin,
				getSameOriginWindow: () => {
					if (!isPopupSameOrigin() || popupClosed) return null;
					return ensurePopupBridge().target;
				},
				getParent: () => popupProxy,
				getTop: () => popupProxy,
				getOpener: () => windowProxy,
				getLength: () =>
					popupHandle
						? popupHandle.document.getElementsByTagName('iframe').length
						: 0,
				isClosed: () => popupClosed,
				navigateFn: (nextUrl) => {
					popupUrl = parseUrlSafe(nextUrl, popupUrl).href;
					popupHandle?.setUrl(popupUrl);
					if (popupHandle) {
						popupHandle.document._inertParentDoc = isPopupSameOrigin()
							? doc
							: null;
					}
					if (popupId) options.onPopupNavigate?.(popupId, popupUrl);
				},
				closeFn: () => {
					popupClosed = true;
					if (popupTarget && typeof popupTarget.close === 'function') {
						(popupTarget.close as () => void)();
					}
					if (popupId) options.onPopupClose?.(popupId);
				},
				focusFn: () => {
					if (popupId) options.onPopupFocus?.(popupId);
				},
				postMessageFn: (message, targetOriginOrOptions, transfer) => {
					const targetOriginArg =
						typeof targetOriginOrOptions === 'string'
							? targetOriginOrOptions
							: (targetOriginOrOptions?.targetOrigin ?? '*');
					const transferList = extractPostMessageTransfer(
						targetOriginOrOptions,
						transfer,
					);
					const ports = extractTransferredPorts(transferList);
					if (
						typeof targetOriginArg !== 'string' ||
						targetOriginArg.length === 0
					) {
						throw new DOMException(
							`Failed to execute 'postMessage': Invalid target origin '${String(targetOriginArg)}'.`,
							'SyntaxError',
						);
					}
					const resolvedTarget =
						targetOriginArg === '/'
							? currentOrigin
							: targetOriginArg === '*'
								? '*'
								: parseUrlSafe(targetOriginArg).origin;
					const cloned = safeClone(message);
					if (popupId && options.onPopupPostMessage) {
						if (!disposed && !popupClosed) {
							options.onPopupPostMessage(
								popupId,
								cloned,
								resolvedTarget,
								transferList,
							);
						}
						return;
					}
					const popupOrig = getPopupOrigin();
					if (
						resolvedTarget !== '*' &&
						(resolvedTarget === 'null' ||
							popupOrig === 'null' ||
							resolvedTarget !== popupOrig)
					) {
						return;
					}
					const { handle } = ensurePopupBridge();
					queueMicrotask(() => {
						if (!disposed && !popupClosed) {
							handle.dispatchMessage(cloned, currentOrigin, windowProxy, ports);
						}
					});
				},
			});

			if (popupId) {
				popupsById.set(popupId, {
					proxy: popupProxy,
					setClosed: (closed) => {
						popupClosed = closed;
					},
					setUrl: (nextUrl) => {
						popupUrl = nextUrl;
						popupHandle?.setUrl(nextUrl);
						if (popupHandle) {
							popupHandle.document._inertParentDoc = isPopupSameOrigin()
								? doc
								: null;
						}
					},
				});
			}

			if (isPopupSameOrigin() && !options.onPopupPostMessage) {
				ensurePopupBridge();
			}

			return popupProxy;
		},
		'open',
		3,
	);

	const chromeObj = {
		app: {
			isInstalled: false,
			InstallState: {
				DISABLED: 'disabled',
				INSTALLED: 'installed',
				NOT_INSTALLED: 'not_installed',
			},
			RunningState: {
				CANNOT_RUN: 'cannot_run',
				READY_TO_RUN: 'ready_to_run',
				RUNNING: 'running',
			},
			getDetails: markNative(() => null, 'getDetails', 0),
			getIsInstalled: markNative(() => false, 'getIsInstalled', 0),
			installState: markNative(() => {}, 'installState', 1),
			runningState: markNative(() => 'cannot_run', 'runningState', 0),
		},
		csi: markNative(
			() => ({
				onloadT: Math.round(timeOrigin),
				pageT: perfNow(),
				startE: Math.round(timeOrigin),
				tran: 15,
			}),
			'csi',
			0,
		),
		loadTimes: markNative(
			() => ({
				commitLoadTime: timeOrigin / 1000,
				connectionInfo: 'h2',
				finishDocumentLoadTime: timeOrigin / 1000,
				finishLoadTime: timeOrigin / 1000,
				firstPaintAfterLoadTime: 0,
				firstPaintTime: timeOrigin / 1000,
				navigationType: 'Other',
				npnNegotiatedProtocol: 'h2',
				requestTime: timeOrigin / 1000,
				startLoadTime: timeOrigin / 1000,
				wasAlternateProtocolAvailable: false,
				wasFetchedViaSpdy: true,
				wasNpnNegotiated: true,
			}),
			'loadTimes',
			0,
		),
		runtime: {
			OnInstalledReason: {
				CHROME_UPDATE: 'chrome_update',
				INSTALL: 'install',
				SHARED_MODULE_UPDATE: 'shared_module_update',
				UPDATE: 'update',
			},
			OnRestartRequiredReason: {
				APP_UPDATE: 'app_update',
				OS_UPDATE: 'os_update',
				PERIODIC: 'periodic',
			},
			PlatformArch: {
				ARM: 'arm',
				ARM64: 'arm64',
				MIPS: 'mips',
				MIPS64: 'mips64',
				X86_32: 'x86-32',
				X86_64: 'x86-64',
			},
			PlatformNaclArch: {
				ARM: 'arm',
				MIPS: 'mips',
				MIPS64: 'mips64',
				X86_32: 'x86-32',
				X86_64: 'x86-64',
			},
			PlatformOs: {
				ANDROID: 'android',
				CROS: 'cros',
				LINUX: 'linux',
				MAC: 'mac',
				OPENBSD: 'openbsd',
				WIN: 'win',
			},
			RequestUpdateCheckStatus: {
				NO_UPDATE: 'no_update',
				THROTTLED: 'throttled',
				UPDATE_AVAILABLE: 'update_available',
			},
			id: undefined as string | undefined,
			connect: markNative(() => {
				throw new Error('Could not establish connection.');
			}, 'connect'),
			sendMessage: markNative(() => {
				throw new Error('Could not establish connection.');
			}, 'sendMessage'),
		},
	};

	class BridgeXPathEvaluator {
		evaluate(
			expression: string,
			contextNode?: VirtualNode | null,
			resolver?: unknown,
			type?: number,
			result?: unknown,
		): VirtualXPathResult {
			return evaluateDocumentXPath(
				expression,
				contextNode,
				resolver,
				type,
				result,
			);
		}
		createExpression(expression: string) {
			return {
				evaluate: (ctx: VirtualNode, type?: number, res?: unknown) =>
					evaluateDocumentXPath(expression, ctx, null, type, res),
			};
		}
	}

	// --- Attach all globals onto target ---
	defineGlobal(target, 'window', windowProxy);
	defineGlobal(target, 'self', windowProxy);
	defineGlobal(target, 'globalThis', windowProxy);
	defineGlobal(target, 'parent', parentWindowProxy);
	defineGlobal(target, 'top', topWindowProxy);
	defineAccessor(
		target,
		'opener',
		() => {
			if (openerOverrideSet) return openerOverrideValue;
			if (options.opener !== undefined) return options.opener;
			return hasOpener ? getOpenerProxy() : null;
		},
		(val) => {
			openerOverrideSet = true;
			openerOverrideValue = val;
		},
	);
	defineGlobal(target, 'frameElement', options.frameElement ?? null);
	defineGlobal(target, 'frames', windowProxy);
	defineAccessor(target, 'length', () => getConnectedIframes().length);
	defineGlobal(
		target,
		'name',
		typeof options.windowName === 'string' ? options.windowName : '',
	);
	defineAccessor(target, 'closed', () => windowClosed);
	defineAccessor(target, 'origin', () => currentOrigin);
	defineAccessor(
		target,
		'isSecureContext',
		() =>
			currentOrigin.startsWith('https://') ||
			currentOrigin.startsWith('http://localhost') ||
			currentOrigin.startsWith('http://127.0.0.1'),
	);

	defineAccessor(target, 'innerWidth', () => viewportWidth);
	defineAccessor(target, 'innerHeight', () => viewportHeight);
	defineAccessor(target, 'outerWidth', () => viewportWidth);
	defineAccessor(target, 'outerHeight', () => viewportHeight);
	defineAccessor(target, 'devicePixelRatio', () => devicePixelRatio);
	const readScrollX = (): number => {
		const docEl = doc.documentElement;
		if (docEl && docEl._isScrollLeftDirty) return docEl.scrollLeft;
		return scrollX;
	};
	const readScrollY = (): number => {
		const docEl = doc.documentElement;
		if (docEl && docEl._isScrollTopDirty) return docEl.scrollTop;
		return scrollY;
	};
	defineAccessor(target, 'scrollX', readScrollX);
	defineAccessor(target, 'scrollY', readScrollY);
	defineAccessor(target, 'pageXOffset', readScrollX);
	defineAccessor(target, 'pageYOffset', readScrollY);

	defineGlobal(target, 'scrollTo', scrollTo);
	defineGlobal(target, 'scroll', scrollTo);
	defineGlobal(target, 'scrollBy', scrollBy);
	defineGlobal(target, 'matchMedia', matchMedia);
	defineGlobal(target, 'getComputedStyle', getComputedStyle);
	defineGlobal(target, 'getSelection', getSelection);
	defineGlobal(target, 'postMessage', postMessage);
	defineGlobal(target, 'open', openWindow);
	defineGlobal(target, 'screen', screenObj);
	defineGlobal(target, 'chrome', chromeObj);

	VirtualEventTarget._bindTargetAlias(target, windowEvents);
	if (windowProxy && typeof windowProxy === 'object') {
		VirtualEventTarget._bindTargetAlias(windowProxy, windowEvents);
	}
	const defaultViewAlias = options.getDefaultView?.();
	if (
		defaultViewAlias &&
		typeof defaultViewAlias === 'object' &&
		defaultViewAlias !== target &&
		defaultViewAlias !== windowProxy
	) {
		VirtualEventTarget._bindTargetAlias(defaultViewAlias, windowEvents);
	}
	let windowInheritsEventTarget: boolean;
	try {
		if (
			windowProxy &&
			typeof windowProxy === 'object' &&
			!options.frameElement
		) {
			Object.setPrototypeOf(windowProxy, BridgeWindow.prototype);
		}
		if (target !== windowProxy) {
			Object.setPrototypeOf(target, BridgeWindow.prototype);
		}
		windowInheritsEventTarget =
			target instanceof VirtualEventTarget ||
			(!options.frameElement && windowProxy instanceof VirtualEventTarget);
	} catch {
		windowInheritsEventTarget = false;
	}
	if (windowInheritsEventTarget) {
		for (const evMethod of [
			'addEventListener',
			'removeEventListener',
			'dispatchEvent',
		]) {
			try {
				Reflect.deleteProperty(target, evMethod);
			} catch {
				// Ignore non-configurable own event methods.
			}
			if (
				windowProxy &&
				typeof windowProxy === 'object' &&
				windowProxy !== target &&
				!options.frameElement
			) {
				try {
					Reflect.deleteProperty(windowProxy, evMethod);
				} catch {
					// Ignore non-configurable own event methods.
				}
			}
		}
	} else {
		defineGlobal(
			target,
			'addEventListener',
			windowEvents.addEventListener.bind(windowEvents),
		);
		defineGlobal(
			target,
			'removeEventListener',
			windowEvents.removeEventListener.bind(windowEvents),
		);
		defineGlobal(
			target,
			'dispatchEvent',
			windowEvents.dispatchEvent.bind(windowEvents),
		);
	}

	defineGlobal(target, 'document', documentProxy);
	if (canReplaceLocation) {
		defineGlobal(target, 'location', locationObj);
	}
	if (boundFetch) {
		defineGlobal(target, 'fetch', boundFetch);
	} else if (typeof target.fetch !== 'function') {
		defineGlobal(target, 'fetch', resolveFetch());
	}
	installWebAssemblyStreaming(target);

	if (options.wsBridge) {
		const wsBridge = options.wsBridge;
		const ensureWsSubscribed = (): void => {
			if (unsubWsEvents || disposed) return;
			unsubWsEvents = wsBridge.onEvent((ev) => {
				if (disposed || !ev || typeof ev !== 'object') return;
				const wsId = Number(ev.wsId);
				if (!Number.isFinite(wsId)) return;
				const ws = openWebSockets.get(wsId);
				if (!ws) return;
				const type = typeof ev.type === 'string' ? ev.type : '';
				if (type === 'open') {
					if (ws.readyState !== 0) return;
					ws.readyState = 1;
					if (typeof ev.protocol === 'string') ws.protocol = ev.protocol;
					if (typeof ev.extensions === 'string') ws.extensions = ev.extensions;
					const openEv = markVirtualEventTrusted(
						new VirtualEvent('open', {
							bubbles: false,
							cancelable: false,
						}),
					);
					ws.dispatchEvent(openEv);
				} else if (type === 'message') {
					if (ws.readyState !== 1 && ws.readyState !== 2) return;
					let delivered: unknown = ev.data ?? null;
					if (
						ev.data instanceof Uint8Array ||
						ev.data instanceof ArrayBuffer ||
						ArrayBuffer.isView(ev.data)
					) {
						if (ws.binaryType === 'arraybuffer') {
							if (ev.data instanceof ArrayBuffer) {
								delivered = ev.data;
							} else if (
								ev.data.buffer instanceof ArrayBuffer &&
								ev.data.byteOffset === 0 &&
								ev.data.byteLength === ev.data.buffer.byteLength
							) {
								delivered = ev.data.buffer;
							} else if (ev.data.buffer instanceof ArrayBuffer) {
								delivered = ev.data.buffer.slice(
									ev.data.byteOffset,
									ev.data.byteOffset + ev.data.byteLength,
								);
							} else {
								const src =
									ev.data instanceof Uint8Array
										? ev.data
										: new Uint8Array(
												ev.data.buffer,
												ev.data.byteOffset,
												ev.data.byteLength,
											);
								const copy = new Uint8Array(src.byteLength);
								copy.set(src);
								delivered = copy.buffer;
							}
						} else {
							const bytes =
								ev.data instanceof Uint8Array
									? ev.data
									: ev.data instanceof ArrayBuffer
										? new Uint8Array(ev.data)
										: new Uint8Array(
												ev.data.buffer,
												ev.data.byteOffset,
												ev.data.byteLength,
											);
							if (typeof Blob === 'function') {
								if (bytes.buffer instanceof ArrayBuffer) {
									delivered = new Blob([bytes as Uint8Array<ArrayBuffer>]);
								} else {
									const copy = new Uint8Array(bytes.byteLength);
									copy.set(bytes);
									delivered = new Blob([copy]);
								}
							} else {
								delivered = bytes;
							}
						}
					}
					const origin = typeof ev.origin === 'string' ? ev.origin : ws._origin;
					const msgEv = markVirtualEventTrusted(
						new VirtualMessageEvent('message', {
							bubbles: false,
							cancelable: false,
							data: delivered,
							origin,
						}),
					);
					ws.dispatchEvent(msgEv);
				} else if (type === 'error') {
					const errEv = markVirtualEventTrusted(
						new VirtualEvent('error', {
							bubbles: false,
							cancelable: false,
						}),
					);
					ws.dispatchEvent(errEv);
				} else if (type === 'close') {
					if (ws.readyState === 3 && !openWebSockets.has(wsId)) return;
					ws.readyState = 3;
					openWebSockets.delete(wsId);
					const code = typeof ev.code === 'number' ? ev.code : 1005;
					const reason = typeof ev.reason === 'string' ? ev.reason : '';
					const wasClean =
						typeof ev.wasClean === 'boolean' ? ev.wasClean : code === 1000;
					const closeEv = markVirtualEventTrusted(
						new VirtualCloseEvent('close', {
							bubbles: false,
							cancelable: false,
							code,
							reason,
							wasClean,
						}),
					);
					ws.dispatchEvent(closeEv);
				}
			});
		};

		class BridgeWebSocket extends VirtualEventTarget {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;

			readonly url: string;
			readonly _wsId: number;
			readonly _origin: string;
			readyState = 0;
			bufferedAmount = 0;
			extensions = '';
			protocol = '';
			private _binaryType: 'blob' | 'arraybuffer' = 'blob';
			private _sendQueue: Promise<void> = Promise.resolve();
			private _pendingAsyncSends = 0;
			declare onopen: ((ev: VirtualEvent) => void) | null;
			declare onmessage: ((ev: VirtualEvent) => void) | null;
			declare onerror: ((ev: VirtualEvent) => void) | null;
			declare onclose: ((ev: VirtualEvent) => void) | null;

			constructor(url: string | URL, protocols?: string | string[]) {
				super();
				if (arguments.length < 1) {
					throw new TypeError(
						"Failed to construct 'WebSocket': 1 argument required, but only 0 present.",
					);
				}
				const rawStr = String(url);
				let parsed: URL;
				try {
					const baseStr =
						currentUrl && currentUrl !== 'about:blank'
							? currentUrl
							: 'https://localhost/';
					const base = new URL(baseStr);
					if (base.protocol === 'http:') base.protocol = 'ws:';
					else if (base.protocol === 'https:') base.protocol = 'wss:';
					parsed = new URL(rawStr, base);
				} catch {
					throw createBridgeDOMException(
						`Failed to construct 'WebSocket': The URL '${rawStr}' is invalid.`,
						'SyntaxError',
					);
				}
				if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
				else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
				if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
					throw createBridgeDOMException(
						`Failed to construct 'WebSocket': The URL's scheme must be either 'ws' or 'wss'. '${parsed.protocol}' is not allowed.`,
						'SyntaxError',
					);
				}
				if (parsed.hash) {
					throw createBridgeDOMException(
						`Failed to construct 'WebSocket': The URL contains a fragment identifier ('${parsed.hash}'). Fragment identifiers are not allowed in WebSocket URLs.`,
						'SyntaxError',
					);
				}

				let normalizedProtocols: string | string[] | undefined;
				if (protocols !== undefined) {
					if (Array.isArray(protocols)) {
						const n = protocols.length;
						if (n === 0) {
							normalizedProtocols = [];
						} else {
							const out: string[] = new Array(n);
							for (let i = 0; i < n; i++) {
								const p = protocols[i];
								out[i] = typeof p === 'string' ? p : String(p);
							}
							normalizedProtocols = out;
						}
					} else {
						normalizedProtocols = String(protocols);
					}
				}

				this._wsId = nextBridgeWsId++;
				this.url = parsed.href;
				this._origin = `${parsed.protocol}//${parsed.host}`;
				openWebSockets.set(this._wsId, this);
				ensureWsSubscribed();
				try {
					wsBridge.open(this._wsId, this.url, normalizedProtocols);
				} catch (err) {
					openWebSockets.delete(this._wsId);
					throw err;
				}
			}

			get binaryType(): 'blob' | 'arraybuffer' {
				return this._binaryType;
			}

			set binaryType(value: 'blob' | 'arraybuffer') {
				if (value === 'blob' || value === 'arraybuffer') {
					this._binaryType = value;
				}
			}

			send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
				if (this.readyState === 0) {
					throw createBridgeDOMException(
						"Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.",
						'InvalidStateError',
					);
				}
				if (this.readyState !== 1) return;
				const dispatchPayload = (
					payload: string | Uint8Array,
					size: number,
				): void => {
					if (this._pendingAsyncSends > 0) {
						this.bufferedAmount += size;
						this._pendingAsyncSends++;
						this._sendQueue = this._sendQueue.then(() => {
							this._pendingAsyncSends--;
							this.bufferedAmount = Math.max(0, this.bufferedAmount - size);
							if (!disposed && this.readyState === 1) {
								wsBridge.send(this._wsId, payload);
							}
						});
						return;
					}
					wsBridge.send(this._wsId, payload);
				};
				if (typeof data === 'string') {
					dispatchPayload(data, utf8ByteLength(data));
					return;
				}
				if (data instanceof Uint8Array) {
					dispatchPayload(data, data.byteLength);
					return;
				}
				if (
					data instanceof ArrayBuffer ||
					(typeof SharedArrayBuffer !== 'undefined' &&
						data instanceof SharedArrayBuffer)
				) {
					const view = new Uint8Array(data);
					dispatchPayload(view, view.byteLength);
					return;
				}
				if (ArrayBuffer.isView(data)) {
					const view = new Uint8Array(
						data.buffer,
						data.byteOffset,
						data.byteLength,
					);
					dispatchPayload(view, view.byteLength);
					return;
				}
				if (typeof Blob !== 'undefined' && data instanceof Blob) {
					const size = data.size;
					this.bufferedAmount += size;
					this._pendingAsyncSends++;
					this._sendQueue = this._sendQueue
						.then(() => data.arrayBuffer())
						.then(
							(buf) => {
								this._pendingAsyncSends--;
								this.bufferedAmount = Math.max(0, this.bufferedAmount - size);
								if (!disposed && this.readyState === 1) {
									wsBridge.send(this._wsId, new Uint8Array(buf));
								}
							},
							() => {
								this._pendingAsyncSends--;
								this.bufferedAmount = Math.max(0, this.bufferedAmount - size);
							},
						);
					return;
				}
				const str = String(data);
				dispatchPayload(str, utf8ByteLength(str));
			}

			close(code?: number, reason?: string): void {
				let normalizedCode: number | undefined;
				if (code !== undefined) {
					const rawCode = Number(code);
					normalizedCode = Number.isFinite(rawCode) ? Math.trunc(rawCode) : NaN;
					if (
						!Number.isFinite(normalizedCode) ||
						(normalizedCode !== 1000 &&
							(normalizedCode < 3000 || normalizedCode > 4999))
					) {
						throw createBridgeDOMException(
							`Failed to execute 'close' on 'WebSocket': The code must be either 1000, or between 3000 and 4999. ${String(rawCode)} is neither.`,
							'InvalidAccessError',
						);
					}
				}
				let normalizedReason: string | undefined;
				if (reason !== undefined) {
					normalizedReason = String(reason);
					if (utf8ByteLength(normalizedReason) > 123) {
						throw createBridgeDOMException(
							"Failed to execute 'close' on 'WebSocket': The message must not be greater than 123 bytes.",
							'SyntaxError',
						);
					}
				}
				if (this.readyState === 2 || this.readyState === 3) return;
				this.readyState = 2;
				wsBridge.close(this._wsId, normalizedCode, normalizedReason);
			}
		}

		for (const [k, v] of [
			['CONNECTING', 0],
			['OPEN', 1],
			['CLOSING', 2],
			['CLOSED', 3],
		] as const) {
			Object.defineProperty(BridgeWebSocket.prototype, k, {
				value: v,
				writable: false,
				enumerable: true,
				configurable: false,
			});
		}

		for (const evName of ['open', 'message', 'error', 'close'] as const) {
			installBridgeIdlHandler(BridgeWebSocket.prototype, evName);
		}
		defineGlobal(target, 'WebSocket', BridgeWebSocket);
		markNativePrototype(BridgeWebSocket, 'WebSocket');
	}

	defineGlobal(target, 'navigator', navigatorObj);
	defineGlobal(target, 'history', historyObj);
	markNativeObject(historyObj, 'History');
	markNativeObject(locationObj, 'Location');
	defineGlobal(target, 'performance', performanceObj);
	defineGlobal(target, 'crypto', cryptoObj);
	defineGlobal(target, 'XMLHttpRequest', BridgeXMLHttpRequest);

	// Storage (wrap existing realm lazy storage or provide in-memory Storage)
	const installStorageGlobal = (key: 'localStorage' | 'sessionStorage') => {
		const prevDesc = Object.getOwnPropertyDescriptor(target, key);
		if (prevDesc && !prevDesc.configurable) return;
		const priorGet = prevDesc?.get;
		const priorVal =
			prevDesc && 'value' in prevDesc ? prevDesc.value : undefined;
		let cached: unknown = null;
		const getStorage = markNative(
			function getStorage(): unknown {
				if (cached) return cached;
				let raw = priorGet ? priorGet.call(target) : priorVal;
				if (!raw || typeof raw !== 'object') {
					raw = new BridgeStorage();
				} else {
					markNativeObject(raw, 'Storage');
				}
				cached = raw;
				return cached;
			},
			`get ${key}`,
			0,
		);
		try {
			Object.defineProperty(target, key, {
				get: getStorage,
				configurable: true,
				enumerable: true,
			});
		} catch {
			// Skip non-configurable storage properties.
		}
	};
	installStorageGlobal('localStorage');
	installStorageGlobal('sessionStorage');

	// Window chrome BarProp instances, External, SpeechSynthesis, Trusted Types
	for (const barName of [
		'statusbar',
		'menubar',
		'toolbar',
		'personalbar',
		'scrollbars',
		'locationbar',
	] as const) {
		defineGlobal(target, barName, new BridgeBarProp(true));
	}
	if (!('external' in target)) {
		defineGlobal(target, 'external', new BridgeExternal());
	}
	if (!('speechSynthesis' in target)) {
		defineGlobal(target, 'speechSynthesis', new BridgeSpeechSynthesis());
	}
	defineGlobal(target, 'trustedTypes', new BridgeTrustedTypePolicyFactory());

	// Standard Web Platform constructors and helpers
	if (typeof AbortSignal === 'function') {
		const abortSignalStatic = AbortSignal as unknown as {
			any?: (signals: Iterable<AbortSignal>) => AbortSignal;
			timeout?: (ms: number) => AbortSignal;
		};
		if (typeof abortSignalStatic.any !== 'function') {
			Object.defineProperty(AbortSignal, 'any', {
				configurable: true,
				writable: true,
				value: function any(signals: Iterable<AbortSignal>): AbortSignal {
					const ctrl = new AbortController();
					const list: AbortSignal[] = [];
					for (const sig of signals) {
						if (sig.aborted) {
							ctrl.abort(sig.reason);
							return ctrl.signal;
						}
						list.push(sig);
					}
					const listeners: Array<{ sig: AbortSignal; fn: () => void }> = [];
					const cleanup = () => {
						for (const item of listeners) {
							try {
								item.sig.removeEventListener('abort', item.fn);
							} catch {
								// Ignore listener removal errors during abort cleanup.
							}
						}
						listeners.length = 0;
					};
					for (const sig of list) {
						const fn = () => {
							cleanup();
							if (!ctrl.signal.aborted) {
								ctrl.abort(sig.reason);
							}
						};
						listeners.push({ sig, fn });
						sig.addEventListener('abort', fn, { once: true });
					}
					return ctrl.signal;
				},
			});
		}
		if (typeof abortSignalStatic.timeout !== 'function') {
			Object.defineProperty(AbortSignal, 'timeout', {
				configurable: true,
				writable: true,
				value: function timeout(ms: number): AbortSignal {
					const rawMs = Number(ms);
					if (!Number.isFinite(rawMs) || rawMs < 0) {
						throw new TypeError(
							`Failed to execute 'timeout' on 'AbortSignal': invalid timeout ${rawMs}`,
						);
					}
					const ctrl = new AbortController();
					const delay = Math.min(rawMs, 0x7fffffff);
					const timer = setTimeout(() => {
						ownedTimers.delete(timer);
						if (!ctrl.signal.aborted) {
							ctrl.abort(
								createBridgeDOMException(
									'The operation timed out.',
									'TimeoutError',
								),
							);
						}
					}, delay);
					ownedTimers.add(timer);
					if (
						typeof (timer as unknown as { unref?: () => void }).unref ===
						'function'
					) {
						(timer as unknown as { unref: () => void }).unref();
					}
					return ctrl.signal;
				},
			});
		}
	}
	const hostBuiltins: Array<[string, unknown]> = [
		['URL', BridgeURL],
		['URLSearchParams', URLSearchParams],
		['AbortController', AbortController],
		['AbortSignal', AbortSignal],
		['TextEncoder', TextEncoder],
		['TextDecoder', TextDecoder],
	];
	if (typeof Headers !== 'undefined') hostBuiltins.push(['Headers', Headers]);
	if (typeof Request !== 'undefined') {
		const NativeRequest = Request;
		class BridgeRequest extends NativeRequest {
			constructor(input: RequestInfo | URL, init?: RequestInit) {
				if (typeof input === 'string') {
					super(parseUrlSafe(input, getBaseUri()).href, init);
				} else if (input instanceof URL) {
					super(input.href, init);
				} else {
					super(input, init);
				}
			}

			override get signal(): AbortSignal {
				return super.signal;
			}

			override clone(): Request {
				const cloned = super.clone();
				Object.setPrototypeOf(cloned, BridgeRequest.prototype);
				return cloned;
			}
		}
		hostBuiltins.push(['Request', BridgeRequest]);
	}
	if (typeof Response !== 'undefined')
		hostBuiltins.push(['Response', Response]);
	if (typeof Blob !== 'undefined') hostBuiltins.push(['Blob', Blob]);
	if (typeof File !== 'undefined') hostBuiltins.push(['File', File]);
	if (typeof DOMException !== 'undefined') {
		hostBuiltins.push(['DOMException', DOMException]);
	}
	if (typeof ReadableStream !== 'undefined') {
		if (
			ReadableStream.prototype &&
			typeof (ReadableStream.prototype as unknown as Record<symbol, unknown>)[
				Symbol.asyncIterator
			] !== 'function'
		) {
			Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, {
				configurable: true,
				writable: true,
				value: async function* (
					this: ReadableStream<unknown>,
					options?: { preventCancel?: boolean },
				) {
					const reader = this.getReader();
					try {
						while (true) {
							const { done, value } = await reader.read();
							if (done) return;
							yield value;
						}
					} finally {
						if (!options?.preventCancel) {
							await reader.cancel().catch(() => {});
						}
						reader.releaseLock();
					}
				},
			});
		}
		hostBuiltins.push(['ReadableStream', ReadableStream]);
	}
	if (typeof WritableStream !== 'undefined') {
		hostBuiltins.push(['WritableStream', WritableStream]);
	}
	if (typeof TransformStream !== 'undefined') {
		hostBuiltins.push(['TransformStream', TransformStream]);
	}
	if (typeof globalThis.TextDecoderStream === 'function') {
		hostBuiltins.push(['TextDecoderStream', globalThis.TextDecoderStream]);
	} else if (
		typeof TransformStream === 'function' &&
		typeof TextDecoder === 'function'
	) {
		class FallbackTextDecoderStream {
			readonly encoding: string;
			readonly fatal: boolean;
			readonly ignoreBOM: boolean;
			readonly readable: ReadableStream<string>;
			readonly writable: WritableStream<BufferSource>;
			constructor(
				label = 'utf-8',
				options?: { fatal?: boolean; ignoreBOM?: boolean },
			) {
				const decoder = new TextDecoder(label, options);
				this.encoding = decoder.encoding;
				this.fatal = decoder.fatal;
				this.ignoreBOM = decoder.ignoreBOM;
				const ts = new TransformStream<BufferSource, string>({
					transform(chunk, controller) {
						const text = decoder.decode(chunk, { stream: true });
						if (text.length > 0) controller.enqueue(text);
					},
					flush(controller) {
						const tail = decoder.decode();
						if (tail.length > 0) controller.enqueue(tail);
					},
				});
				this.readable = ts.readable;
				this.writable = ts.writable;
			}
		}
		hostBuiltins.push(['TextDecoderStream', FallbackTextDecoderStream]);
	}
	if (typeof globalThis.TextEncoderStream === 'function') {
		hostBuiltins.push(['TextEncoderStream', globalThis.TextEncoderStream]);
	} else if (
		typeof TransformStream === 'function' &&
		typeof TextEncoder === 'function'
	) {
		class FallbackTextEncoderStream {
			readonly encoding = 'utf-8';
			readonly readable: ReadableStream<Uint8Array>;
			readonly writable: WritableStream<string>;
			constructor() {
				const encoder = new TextEncoder();
				const ts = new TransformStream<string, Uint8Array>({
					transform(chunk, controller) {
						const str = typeof chunk === 'string' ? chunk : String(chunk);
						const len = str.length;
						if (len === 0) return;
						let encoded: Uint8Array | undefined;
						if (len <= 128) {
							const out = new Uint8Array(len);
							let ascii = true;
							for (let i = 0; i < len; i++) {
								const c = str.charCodeAt(i);
								if (c >= 0x80) {
									ascii = false;
									break;
								}
								out[i] = c;
							}
							if (ascii) encoded = out;
						}
						controller.enqueue(encoded ?? encoder.encode(str));
					},
				});
				this.readable = ts.readable;
				this.writable = ts.writable;
			}
		}
		hostBuiltins.push(['TextEncoderStream', FallbackTextEncoderStream]);
	}
	if (typeof globalThis.CompressionStream === 'function') {
		hostBuiltins.push(['CompressionStream', globalThis.CompressionStream]);
	}
	if (typeof globalThis.DecompressionStream === 'function') {
		hostBuiltins.push(['DecompressionStream', globalThis.DecompressionStream]);
	}
	for (const [name, ctor] of hostBuiltins) {
		defineGlobal(target, name, ctor);
		if (typeof ctor === 'function') {
			markNative(ctor, name);
		}
	}
	const BridgeFormData = createBridgeFormDataCtor();
	if (BridgeFormData) {
		defineGlobal(target, 'FormData', BridgeFormData);
		markNativePrototype(BridgeFormData, 'FormData');
	}
	defineGlobal(
		target,
		'atob',
		typeof globalThis.atob === 'function'
			? (s: string) => globalThis.atob(s)
			: fallbackAtob,
	);
	defineGlobal(
		target,
		'btoa',
		typeof globalThis.btoa === 'function'
			? (s: string) => globalThis.btoa(s)
			: fallbackBtoa,
	);
	defineGlobal(
		target,
		'structuredClone',
		typeof globalThis.structuredClone === 'function'
			? <T>(v: T, opts?: StructuredSerializeOptions) =>
					globalThis.structuredClone(v, opts)
			: safeClone,
	);

	// Always wrap timer/microtask globals so callbacks queued before dispose()
	// (e.g. during a navigation / LOAD_HTML that wipes the realm backing store)
	// cannot execute against a disposed realm with undefined document/clearTimeout.
	const runCallback = <T>(cb: () => T): T =>
		isCompartmentMode ? withScopedStackSanitizer(cb, () => currentUrl) : cb();
	const nativeQueueMicrotask =
		typeof target.queueMicrotask === 'function'
			? (target.queueMicrotask as typeof queueMicrotask).bind(target)
			: queueMicrotask;
	defineGlobal(
		target,
		'queueMicrotask',
		markNative(
			(fn: VoidFunction) => {
				if (disposed || typeof fn !== 'function') return;
				nativeQueueMicrotask(() => {
					if (!disposed) runCallback(fn);
				});
			},
			'queueMicrotask',
			1,
		),
	);
	const nativeSetTimeout =
		typeof target.setTimeout === 'function'
			? (target.setTimeout as typeof setTimeout).bind(target)
			: setTimeout;
	const nativeClearTimeout =
		typeof target.clearTimeout === 'function'
			? (target.clearTimeout as typeof clearTimeout).bind(target)
			: clearTimeout;
	const nativeSetInterval =
		typeof target.setInterval === 'function'
			? (target.setInterval as typeof setInterval).bind(target)
			: setInterval;
	const nativeClearInterval =
		typeof target.clearInterval === 'function'
			? (target.clearInterval as typeof clearInterval).bind(target)
			: clearInterval;
	defineGlobal(
		target,
		'setTimeout',
		markNative(
			(
				fn: string | ((...args: unknown[]) => void),
				delay?: number,
				...args: unknown[]
			) => {
				if (disposed) return 0;
				if (typeof fn !== 'function') {
					const id = nativeSetTimeout(
						fn as unknown as TimerHandler,
						delay,
						...args,
					);
					ownedTimers.add(id);
					return id;
				}
				const id = nativeSetTimeout(() => {
					ownedTimers.delete(id);
					if (!disposed) {
						runCallback(() => fn(...args));
					}
				}, delay);
				ownedTimers.add(id);
				return id;
			},
			'setTimeout',
			1,
		),
	);
	defineGlobal(
		target,
		'clearTimeout',
		markNative(
			(id: ReturnType<typeof setTimeout>) => {
				if (!ownedTimers.delete(id)) return;
				nativeClearTimeout(id);
			},
			'clearTimeout',
			1,
		),
	);
	defineGlobal(
		target,
		'setInterval',
		markNative(
			(
				fn: string | ((...args: unknown[]) => void),
				delay?: number,
				...args: unknown[]
			) => {
				if (disposed) return 0;
				if (typeof fn !== 'function') {
					const id = nativeSetInterval(
						fn as unknown as TimerHandler,
						delay,
						...args,
					);
					ownedIntervals.add(id);
					return id;
				}
				const id = nativeSetInterval(() => {
					if (!disposed) runCallback(() => fn(...args));
				}, delay);
				ownedIntervals.add(id);
				return id;
			},
			'setInterval',
			1,
		),
	);
	defineGlobal(
		target,
		'clearInterval',
		markNative(
			(id: ReturnType<typeof setInterval>) => {
				if (!ownedIntervals.delete(id)) return;
				nativeClearInterval(id);
			},
			'clearInterval',
			1,
		),
	);
	{
		// In Chromium, DedicatedWorkerGlobalScope.requestAnimationFrame is driven
		// by WorkerAnimationFrameProvider and can permanently stop firing after a
		// long synchronous task or when no OffscreenCanvas is committing frames,
		// deadlocking guest schedulers (e.g. YouTube's yt.scheduler). Only bind
		// native rAF on a real Window (or an explicit custom/mock target rAF);
		// inside Workers use the 60 Hz timer loop.
		const hasWindow = typeof window !== 'undefined';
		const hasCustomTargetRaf =
			typeof target.requestAnimationFrame === 'function' &&
			typeof target.cancelAnimationFrame === 'function' &&
			(hasWindow ||
				target.requestAnimationFrame !== globalThis.requestAnimationFrame);
		const nativeRaf = hasCustomTargetRaf
			? (
					target.requestAnimationFrame as (cb: (ts: number) => void) => number
				).bind(target)
			: hasWindow &&
				  typeof globalThis.requestAnimationFrame === 'function' &&
				  typeof globalThis.cancelAnimationFrame === 'function'
				? globalThis.requestAnimationFrame.bind(globalThis)
				: null;
		const nativeCancelRaf = hasCustomTargetRaf
			? (target.cancelAnimationFrame as (id: number) => void).bind(target)
			: hasWindow && typeof globalThis.cancelAnimationFrame === 'function'
				? globalThis.cancelAnimationFrame.bind(globalThis)
				: null;

		if (nativeRaf && nativeCancelRaf) {
			rafTeardownHooks.push(() => {
				for (const id of ownedRafs) {
					nativeCancelRaf(id);
				}
				ownedRafs.clear();
			});
			defineGlobal(
				target,
				'requestAnimationFrame',
				markNative(
					(cb: (ts: number) => void) => {
						if (disposed || typeof cb !== 'function') return 0;
						const id = nativeRaf((ts: number) => {
							ownedRafs.delete(id);
							if (!disposed) runCallback(() => cb(ts));
						});
						ownedRafs.add(id);
						return id;
					},
					'requestAnimationFrame',
					1,
				),
			);
			defineGlobal(
				target,
				'cancelAnimationFrame',
				markNative(
					(id: number) => {
						const numId = Number(id);
						if (!ownedRafs.has(numId)) return;
						ownedRafs.delete(numId);
						nativeCancelRaf(numId);
					},
					'cancelAnimationFrame',
					1,
				),
			);
		} else {
			const FRAME_MS = 1000 / 60;
			const workerNativeRaf =
				typeof globalThis.requestAnimationFrame === 'function'
					? globalThis.requestAnimationFrame.bind(globalThis)
					: null;
			const workerNativeCancelRaf =
				typeof globalThis.cancelAnimationFrame === 'function'
					? globalThis.cancelAnimationFrame.bind(globalThis)
					: null;
			let nextRafId = 1;
			let nextFrameTargetMs = 0;
			let frameTimer: ReturnType<typeof setTimeout> | null = null;
			let nativeFrameHandle: number | null = null;
			let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
			let recoveryProbeHandle: number | null = null;
			let workerRafStalled = false;
			const pendingRafCallbacks = new Map<number, (ts: number) => void>();

			const cancelScheduledFrame = (): void => {
				if (nativeFrameHandle !== null && workerNativeCancelRaf) {
					try {
						workerNativeCancelRaf(nativeFrameHandle);
					} catch {
						// Ignore cancel errors.
					}
				}
				nativeFrameHandle = null;
				if (frameTimer !== null) {
					ownedTimers.delete(frameTimer);
					clearTimeout(frameTimer);
					frameTimer = null;
				}
				if (watchdogTimer !== null) {
					ownedTimers.delete(watchdogTimer);
					clearTimeout(watchdogTimer);
					watchdogTimer = null;
				}
			};

			rafTeardownHooks.push(() => {
				cancelScheduledFrame();
				if (recoveryProbeHandle !== null && workerNativeCancelRaf) {
					try {
						workerNativeCancelRaf(recoveryProbeHandle);
					} catch {
						// Ignore cancel errors.
					}
				}
				recoveryProbeHandle = null;
				pendingRafCallbacks.clear();
			});

			const flushFrame = (frameTs: number, fromNative: boolean): void => {
				if (fromNative) {
					nativeFrameHandle = null;
					if (watchdogTimer !== null) {
						ownedTimers.delete(watchdogTimer);
						clearTimeout(watchdogTimer);
						watchdogTimer = null;
					}
				} else {
					const timer = frameTimer;
					frameTimer = null;
					if (timer !== null) ownedTimers.delete(timer);
				}
				if (disposed) {
					pendingRafCallbacks.clear();
					return;
				}
				const ts =
					typeof frameTs === 'number' && Number.isFinite(frameTs)
						? frameTs
						: perfNow();
				nextFrameTargetMs = perfNow() + FRAME_MS;
				const batch = new Array<
					typeof pendingRafCallbacks extends Map<number, infer V> ? V : never
				>(pendingRafCallbacks.size);
				let bi = 0;
				for (const fn of pendingRafCallbacks.values()) batch[bi++] = fn;
				pendingRafCallbacks.clear();
				for (let i = 0; i < batch.length; i++) {
					if (disposed) break;
					try {
						runCallback(() => batch[i](ts));
					} catch {
						// Isolate per-callback exceptions from remaining frame callbacks.
					}
				}
			};

			const scheduleNextFrame = (): void => {
				if (
					disposed ||
					frameTimer !== null ||
					nativeFrameHandle !== null ||
					pendingRafCallbacks.size === 0
				) {
					return;
				}
				if (workerNativeRaf && !workerRafStalled) {
					nativeFrameHandle = workerNativeRaf((ts: number) =>
						flushFrame(ts, true),
					);
					watchdogTimer = setTimeout(() => {
						const wd = watchdogTimer;
						watchdogTimer = null;
						if (wd !== null) ownedTimers.delete(wd);
						if (disposed) return;
						if (nativeFrameHandle !== null && workerNativeCancelRaf) {
							try {
								workerNativeCancelRaf(nativeFrameHandle);
							} catch {
								// Ignore cancel errors.
							}
						}
						nativeFrameHandle = null;
						workerRafStalled = true;
						if (recoveryProbeHandle === null) {
							try {
								recoveryProbeHandle = workerNativeRaf(() => {
									recoveryProbeHandle = null;
									if (!disposed) workerRafStalled = false;
								});
							} catch {
								recoveryProbeHandle = null;
							}
						}
						flushFrame(perfNow(), false);
					}, 50);
					ownedTimers.add(watchdogTimer);
					return;
				}
				const now = perfNow();
				const remaining = nextFrameTargetMs > 0 ? nextFrameTargetMs - now : 0;
				const delay = remaining > 0 ? Math.min(17, Math.round(remaining)) : 0;
				frameTimer = setTimeout(() => flushFrame(perfNow(), false), delay);
				ownedTimers.add(frameTimer);
			};

			defineGlobal(
				target,
				'requestAnimationFrame',
				markNative(
					(cb: (ts: number) => void) => {
						if (disposed || typeof cb !== 'function') return 0;
						const id = nextRafId++;
						pendingRafCallbacks.set(id, cb);
						scheduleNextFrame();
						return id;
					},
					'requestAnimationFrame',
					1,
				),
			);
			defineGlobal(
				target,
				'cancelAnimationFrame',
				markNative(
					(id: number) => {
						pendingRafCallbacks.delete(Number(id));
						if (pendingRafCallbacks.size === 0) {
							cancelScheduledFrame();
						}
					},
					'cancelAnimationFrame',
					1,
				),
			);
		}
	}

	// Observers
	defineGlobal(target, 'MutationObserver', VirtualMutationObserver);
	defineGlobal(target, 'ResizeObserver', BridgeResizeObserver);
	defineGlobal(target, 'ResizeObserverEntry', BridgeResizeObserverEntry);
	defineGlobal(target, 'IntersectionObserver', BridgeIntersectionObserver);
	defineGlobal(
		target,
		'IntersectionObserverEntry',
		BridgeIntersectionObserverEntry,
	);

	// DOM constructors & constants
	Object.assign(VirtualEvent, EVENT_PHASE);
	Object.assign(VirtualNode, NODE_TYPE);
	Object.setPrototypeOf(
		customElementsRegistry,
		BridgeCustomElementRegistry.prototype,
	);
	markNativeObject(customElementsRegistry, 'CustomElementRegistry');
	markNativeObject(VirtualNodeFilter, 'NodeFilter');

	// Spec DOM constructors bound to the current document so `new DocumentFragment()`,
	// `new Text(data)`, and `new Comment(data)` receive a valid `ownerDocument`
	// and nodeId while preserving prototype identity and `instanceof` checks.
	const BridgeDocumentFragment: typeof VirtualDocumentFragment = new Proxy(
		VirtualDocumentFragment,
		{
			construct(targetCtor, _args, newTarget): VirtualDocumentFragment {
				if (newTarget === BridgeDocumentFragment) {
					return doc.createDocumentFragment();
				}
				return Reflect.construct(
					targetCtor,
					[doc, doc._allocateNodeId()],
					newTarget,
				) as VirtualDocumentFragment;
			},
		},
	);
	const BridgeText: typeof VirtualText = new Proxy(VirtualText, {
		construct(targetCtor, args, newTarget): VirtualText {
			const data =
				args.length > 0 && args[0] !== undefined ? String(args[0]) : '';
			if (newTarget === BridgeText) {
				return doc.createTextNode(data);
			}
			return Reflect.construct(
				targetCtor,
				[doc, doc._allocateNodeId(), data],
				newTarget,
			) as VirtualText;
		},
	});
	const BridgeComment: typeof VirtualComment = new Proxy(VirtualComment, {
		construct(targetCtor, args, newTarget): VirtualComment {
			const data =
				args.length > 0 && args[0] !== undefined ? String(args[0]) : '';
			if (newTarget === BridgeComment) {
				return doc.createComment(data);
			}
			return Reflect.construct(
				targetCtor,
				[doc, doc._allocateNodeId(), data],
				newTarget,
			) as VirtualComment;
		},
	});

	const bridgedCtors: Array<[string, unknown]> = [
		['XMLHttpRequest', BridgeXMLHttpRequest],
		['MutationObserver', VirtualMutationObserver],
		['ResizeObserver', BridgeResizeObserver],
		['ResizeObserverEntry', BridgeResizeObserverEntry],
		['IntersectionObserver', BridgeIntersectionObserver],
		['IntersectionObserverEntry', BridgeIntersectionObserverEntry],
		['Event', VirtualEvent],
		['CustomEvent', VirtualCustomEvent],
		['UIEvent', VirtualUIEvent],
		['MouseEvent', VirtualMouseEvent],
		['PointerEvent', VirtualPointerEvent],
		['KeyboardEvent', VirtualKeyboardEvent],
		['FocusEvent', VirtualFocusEvent],
		['InputEvent', VirtualInputEvent],
		['WheelEvent', VirtualWheelEvent],
		['TouchEvent', BridgeTouchEvent],
		['MessageEvent', VirtualMessageEvent],
		['ErrorEvent', VirtualErrorEvent],
		['PromiseRejectionEvent', VirtualPromiseRejectionEvent],
		['HashChangeEvent', VirtualHashChangeEvent],
		['PopStateEvent', VirtualPopStateEvent],
		['PageTransitionEvent', BridgePageTransitionEvent],
		['StorageEvent', VirtualStorageEvent],
		['AnimationEvent', BridgeAnimationEvent],
		['TransitionEvent', BridgeTransitionEvent],
		['ClipboardEvent', BridgeClipboardEvent],
		['DragEvent', BridgeDragEvent],
		['DataTransfer', BridgeDataTransfer],
		['DataTransferItem', BridgeDataTransferItem],
		['DataTransferItemList', BridgeDataTransferItemList],
		['SubmitEvent', VirtualSubmitEvent],
		['ToggleEvent', VirtualToggleEvent],
		['ProgressEvent', VirtualProgressEvent],
		['CloseEvent', VirtualCloseEvent],
		['CompositionEvent', BridgeCompositionEvent],
		['BeforeUnloadEvent', BridgeBeforeUnloadEvent],
		['SecurityPolicyViolationEvent', BridgeSecurityPolicyViolationEvent],
		['EventTarget', VirtualEventTarget],
		['Window', BridgeWindow],
		['Node', VirtualNode],
		['CharacterData', BridgeCharacterData],
		['ProcessingInstruction', BridgeProcessingInstruction],
		['DocumentType', BridgeDocumentType],
		['Attr', VirtualAttr],
		['NamedNodeMap', VirtualNamedNodeMap],
		['NodeList', VirtualNodeList],
		['RadioNodeList', VirtualRadioNodeList],
		['HTMLCollection', VirtualHTMLCollection],
		['HTMLFormControlsCollection', VirtualHTMLFormControlsCollection],
		['DOMTokenList', VirtualTokenList],
		['CSSStyleDeclaration', VirtualStyleDeclaration],
		['Element', VirtualElement],
		['HTMLElement', BridgeHTMLElement],
		['HTMLHtmlElement', BridgeHTMLHtmlElement],
		['HTMLHeadElement', BridgeHTMLHeadElement],
		['HTMLBodyElement', BridgeHTMLBodyElement],
		['HTMLDivElement', BridgeHTMLDivElement],
		['HTMLSpanElement', BridgeHTMLSpanElement],
		['HTMLParagraphElement', BridgeHTMLParagraphElement],
		['HTMLButtonElement', BridgeHTMLButtonElement],
		['HTMLImageElement', BridgeHTMLImageElement],
		['HTMLLinkElement', BridgeHTMLLinkElement],
		['HTMLStyleElement', BridgeHTMLStyleElement],
		['HTMLMetaElement', BridgeHTMLMetaElement],
		['HTMLTitleElement', BridgeHTMLTitleElement],
		['HTMLSelectElement', BridgeHTMLSelectElement],
		['HTMLOptionElement', BridgeHTMLOptionElement],
		['HTMLTextAreaElement', BridgeHTMLTextAreaElement],
		['HTMLTableElement', BridgeHTMLTableElement],
		['HTMLUListElement', BridgeHTMLUListElement],
		['HTMLOListElement', BridgeHTMLOListElement],
		['HTMLLIElement', BridgeHTMLLIElement],
		['HTMLSlotElement', BridgeHTMLSlotElement],
		['HTMLDialogElement', BridgeHTMLDialogElement],
		['HTMLDetailsElement', BridgeHTMLDetailsElement],
		['HTMLHeadingElement', BridgeHTMLHeadingElement],
		['HTMLLabelElement', BridgeHTMLLabelElement],
		['HTMLUnknownElement', BridgeHTMLUnknownElement],
		['HTMLInputElement', BridgeHTMLInputElement],
		['HTMLAnchorElement', BridgeHTMLAnchorElement],
		['HTMLFormElement', BridgeHTMLFormElement],
		['HTMLScriptElement', BridgeHTMLScriptElement],
		['HTMLIFrameElement', BridgeHTMLIFrameElement],
		['HTMLTemplateElement', BridgeHTMLTemplateElement],
		['HTMLSourceElement', BridgeHTMLSourceElement],
		['HTMLTrackElement', BridgeHTMLTrackElement],
		['HTMLFieldSetElement', BridgeHTMLFieldSetElement],
		['HTMLLegendElement', BridgeHTMLLegendElement],
		['HTMLOptGroupElement', BridgeHTMLOptGroupElement],
		['HTMLDataListElement', BridgeHTMLDataListElement],
		['HTMLProgressElement', BridgeHTMLProgressElement],
		['HTMLMeterElement', BridgeHTMLMeterElement],
		['HTMLOutputElement', BridgeHTMLOutputElement],
		['HTMLPreElement', BridgeHTMLPreElement],
		['HTMLQuoteElement', BridgeHTMLQuoteElement],
		['HTMLBRElement', BridgeHTMLBRElement],
		['HTMLHRElement', BridgeHTMLHRElement],
		['HTMLModElement', BridgeHTMLModElement],
		['HTMLTableRowElement', BridgeHTMLTableRowElement],
		['HTMLTableCellElement', BridgeHTMLTableCellElement],
		['HTMLTableSectionElement', BridgeHTMLTableSectionElement],
		['HTMLDListElement', BridgeHTMLDListElement],
		['HTMLMenuElement', BridgeHTMLMenuElement],
		['HTMLBaseElement', BridgeHTMLBaseElement],
		['HTMLParamElement', BridgeHTMLParamElement],
		['HTMLObjectElement', BridgeHTMLObjectElement],
		['HTMLEmbedElement', BridgeHTMLEmbedElement],
		['HTMLPictureElement', BridgeHTMLPictureElement],
		['HTMLMapElement', BridgeHTMLMapElement],
		['HTMLAreaElement', BridgeHTMLAreaElement],
		['HTMLTimeElement', BridgeHTMLTimeElement],
		['HTMLDataElement', BridgeHTMLDataElement],
		['Document', BridgeHTMLDocument],
		['HTMLDocument', BridgeHTMLDocument],
		['DocumentFragment', BridgeDocumentFragment],
		['ShadowRoot', VirtualShadowRoot],
		['Text', BridgeText],
		['CDATASection', BridgeCDATASection],
		['Comment', BridgeComment],
		['DOMParser', BridgeDOMParser],
		['ViewTransition', BridgeViewTransition],
		['XMLSerializer', VirtualXMLSerializer],
		['XPathEvaluator', BridgeXPathEvaluator],
		['BroadcastChannel', BridgeBroadcastChannel],
		['CustomElementRegistry', BridgeCustomElementRegistry],
		['ElementInternals', BridgeElementInternals],
		['StyleSheet', BridgeStyleSheet],
		['StyleSheetList', BridgeStyleSheetList],
		['MediaList', VirtualMediaList],
		['CSSRule', VirtualCSSRule],
		['CSSStyleRule', VirtualCSSStyleRule],
		['CSSMediaRule', VirtualCSSMediaRule],
		['CSSKeyframesRule', BridgeCSSKeyframesRule],
		['CSSKeyframeRule', BridgeCSSKeyframeRule],
		['PerformanceEntry', BridgePerformanceEntry],
		['PerformanceMark', BridgePerformanceMark],
		['PerformanceMeasure', BridgePerformanceMeasure],
		['PerformanceNavigationTiming', BridgePerformanceNavigationTiming],
		['PerformanceResourceTiming', BridgePerformanceResourceTiming],
		['ScreenOrientation', BridgeScreenOrientation],
		['Storage', BridgeStorage],
		['BarProp', BridgeBarProp],
		['External', BridgeExternal],
		['MimeType', BridgeMimeType],
		['MimeTypeArray', BridgeMimeTypeArray],
		['Plugin', BridgePlugin],
		['PluginArray', BridgePluginArray],
		['GPU', BridgeGPU],
		['Gamepad', BridgeGamepad],
		['SpeechSynthesis', BridgeSpeechSynthesis],
		['SpeechSynthesisUtterance', BridgeSpeechSynthesisUtterance],
		['TrustedHTML', BridgeTrustedHTML],
		['TrustedScript', BridgeTrustedScript],
		['TrustedScriptURL', BridgeTrustedScriptURL],
		['TrustedTypePolicy', BridgeTrustedTypePolicy],
		['TrustedTypePolicyFactory', BridgeTrustedTypePolicyFactory],
		['Animation', VirtualAnimation],
		['KeyframeEffect', VirtualKeyframeEffect],
		['DocumentTimeline', VirtualDocumentTimeline],
	];

	Object.defineProperty(VirtualElement.prototype, 'attributes', {
		configurable: true,
		enumerable: true,
		get: markNative(
			function attributes(this: VirtualElement): VirtualNamedNodeMap {
				if (!(this instanceof VirtualElement)) {
					throw new TypeError('Illegal invocation');
				}
				let map = elementNamedNodeMaps.get(this);
				if (!map) {
					map = new VirtualNamedNodeMap(this);
					elementNamedNodeMaps.set(this, map);
				}
				return map;
			},
			'get attributes',
			0,
		),
	});

	wrapCollectionGetter(VirtualNode.prototype, 'childNodes', false);
	wrapCollectionGetter(VirtualElement.prototype, 'children', true);
	wrapCollectionGetter(VirtualDocument.prototype, 'children', true);
	wrapCollectionGetter(VirtualDocumentFragment.prototype, 'children', true);
	wrapCollectionMethod(VirtualElement.prototype, 'querySelectorAll', false);
	wrapCollectionMethod(VirtualDocument.prototype, 'querySelectorAll', false);
	wrapCollectionMethod(
		VirtualDocumentFragment.prototype,
		'querySelectorAll',
		false,
	);
	wrapCollectionMethod(VirtualElement.prototype, 'getElementsByTagName', true);
	wrapCollectionMethod(VirtualDocument.prototype, 'getElementsByTagName', true);
	wrapCollectionMethod(
		VirtualElement.prototype,
		'getElementsByClassName',
		true,
	);
	wrapCollectionMethod(
		VirtualDocument.prototype,
		'getElementsByClassName',
		true,
	);

	for (const [name, ctor] of bridgedCtors) {
		defineGlobal(target, name, ctor);
		markNativePrototype(ctor, name);
	}

	defineGlobal(target, 'NodeFilter', VirtualNodeFilter);
	defineGlobal(target, 'customElements', customElementsRegistry);

	// Synchronous dialog hooks (wired to SAB + Atomics.wait in workers or onDialog in-process)
	const dialogHandler = options.onDialog;
	defineGlobal(
		target,
		'alert',
		markNative(
			function alert(message = ''): void {
				dialogHandler?.({ type: 'alert', message: String(message) });
			},
			'alert',
			0,
		),
	);
	defineGlobal(
		target,
		'confirm',
		markNative(
			function confirm(message = ''): boolean {
				if (!dialogHandler) return false;
				return Boolean(
					dialogHandler({ type: 'confirm', message: String(message) }),
				);
			},
			'confirm',
			0,
		),
	);
	defineGlobal(
		target,
		'prompt',
		markNative(
			function prompt(message = '', defaultValue?: string): string | null {
				if (!dialogHandler) return null;
				const res = dialogHandler({
					type: 'prompt',
					message: String(message),
					defaultValue:
						defaultValue !== undefined ? String(defaultValue) : undefined,
				});
				return res === null || res === undefined ? null : String(res);
			},
			'prompt',
			0,
		),
	);
	defineGlobal(
		target,
		'focus',
		markNative(() => {}, 'focus', 0),
	);
	defineGlobal(
		target,
		'blur',
		markNative(() => {}, 'blur', 0),
	);
	defineGlobal(
		target,
		'close',
		markNative(
			() => {
				windowClosed = true;
				options.onClose?.();
			},
			'close',
			0,
		),
	);
	defineGlobal(
		target,
		'stop',
		markNative(() => {}, 'stop', 0),
	);
	defineGlobal(
		target,
		'print',
		markNative(() => {}, 'print', 0),
	);

	// Lazily install extended MDN Web Platform APIs (zero boot overhead via
	// memoized getters): IndexedDB, CacheStorage, CookieStore, Permissions,
	// Locks, Navigation, Worker/SharedWorker, WebAudio, WebRTC, Canvas 2D,
	// OffscreenCanvas, WebGL/WebGL2, SVG, MediaSource, EventSource, FileReader,
	// PerformanceObserver, Notification, ReportingObserver, VisualViewport,
	// FontFace, CSS, Selection, Range, TreeWalker, NodeIterator, and XPathResult.
	const platformApis = installWorkerPlatformApis(target, {
		url: currentUrl,
		getUrl: () => currentUrl,
		origin: currentOrigin,
		onUrlChange: (nextUrl, meta) => updateUrlState(nextUrl, meta),
		cookieJar,
		fetchFn: boundFetch ?? options.fetchFn,
		resolveBlobUrl: (blobUrl: string) => objectUrlBlobs.get(blobUrl),
		getNavigatorSnapshot: () => {
			const navAny = navigatorObj as Record<string, unknown>;
			return {
				userAgent: navigatorObj.userAgent,
				appVersion: navigatorObj.appVersion,
				appName: navigatorObj.appName,
				appCodeName:
					typeof navAny.appCodeName === 'string'
						? navAny.appCodeName
						: 'Mozilla',
				platform: navigatorObj.platform,
				product: typeof navAny.product === 'string' ? navAny.product : 'Gecko',
				productSub:
					typeof navAny.productSub === 'string'
						? navAny.productSub
						: '20030107',
				vendor: navigatorObj.vendor,
				language: navigatorObj.language,
				languages: Array.isArray(navigatorObj.languages)
					? Array.from(navigatorObj.languages)
					: [navigatorObj.language],
				hardwareConcurrency: navigatorObj.hardwareConcurrency,
				deviceMemory:
					typeof navAny.deviceMemory === 'number' ? navAny.deviceMemory : 8,
				maxTouchPoints: navigatorObj.maxTouchPoints,
				onLine: navigatorObj.onLine,
				webdriver: navigatorObj.webdriver,
			};
		},
	});
	const graphicsMediaApis = installWorkerGraphicsMediaApis(target, {
		url: currentUrl,
		origin: currentOrigin,
		fetchFn: boundFetch ?? options.fetchFn,
		mediaBridge: options.mediaBridge,
		hostMseCodecs: options.hostMseCodecs,
	});
	if (typeof options.deviceMemory === 'number' && options.deviceMemory > 0) {
		try {
			Object.defineProperty(navigatorObj, 'deviceMemory', {
				value: options.deviceMemory,
				writable: false,
				enumerable: true,
				configurable: true,
			});
		} catch {
			// Ignore if non-configurable.
		}
	}

	// Bridge HTMLCanvasElement onto target.HTMLCanvasElement while keeping the
	// lazy WorkerHTMLCanvasElement 2D/WebGL/WebGL2 backing from graphicsMediaApis.
	const graphicsCanvasDesc = Object.getOwnPropertyDescriptor(
		target,
		'HTMLCanvasElement',
	);
	let cachedWorkerCanvasCtor:
		(new (w?: number, h?: number) => VirtualHTMLCanvasElement) | null = null;
	resolveWorkerCanvasCtor = () => {
		if (cachedWorkerCanvasCtor) return cachedWorkerCanvasCtor;
		const raw = graphicsCanvasDesc?.get
			? graphicsCanvasDesc.get.call(target)
			: graphicsCanvasDesc?.value;
		// Keep BridgeHTMLCanvasElement on target (lazy getter redefines target.HTMLCanvasElement).
		defineGlobal(target, 'HTMLCanvasElement', BridgeHTMLCanvasElement);
		if (typeof raw === 'function') {
			cachedWorkerCanvasCtor = raw as new (
				w?: number,
				h?: number,
			) => VirtualHTMLCanvasElement;
		}
		return cachedWorkerCanvasCtor;
	};
	defineGlobal(target, 'HTMLCanvasElement', BridgeHTMLCanvasElement);
	markNativePrototype(BridgeHTMLCanvasElement, 'HTMLCanvasElement');

	// Wrap FileReader so host Blob/File instances (exposed on target.Blob /
	// target.File and returned by BridgeResponse.blob()) work seamlessly with
	// VirtualFileReader alongside VirtualBlob instances.
	const isHostReadableBlob = (
		value: unknown,
	): value is {
		size: number;
		type?: string;
		arrayBuffer: () => Promise<ArrayBuffer>;
	} => {
		if (!value || typeof value !== 'object') return false;
		if (value instanceof VirtualBlob) return false;
		if (typeof Blob !== 'undefined' && value instanceof Blob) return true;
		if (typeof File !== 'undefined' && value instanceof File) return true;
		const rec = value as { size?: unknown; arrayBuffer?: unknown };
		return (
			typeof rec.size === 'number' && typeof rec.arrayBuffer === 'function'
		);
	};
	let cachedBridgeFileReader: (new () => VirtualFileReader) | null = null;
	const getBridgeFileReader = (): new () => VirtualFileReader => {
		if (cachedBridgeFileReader) return cachedBridgeFileReader;
		class BridgeFileReader extends VirtualFileReader {
			private _hostReadToken = 0;

			private _readHostBlob(
				blob: unknown,
				invokeSuper: (vblob: VirtualBlob) => void,
			): void {
				if (!isHostReadableBlob(blob)) {
					invokeSuper(blob as VirtualBlob);
					return;
				}
				if (this.readyState === VirtualFileReader.LOADING) {
					throw createBridgeDOMException(
						'The object is already busy reading Blobs.',
						'InvalidStateError',
					);
				}
				const token = ++this._hostReadToken;
				const self = this as unknown as {
					_readyState: 0 | 1 | 2;
					_result: string | ArrayBuffer | null;
					_error: Error | null;
				};
				self._readyState = VirtualFileReader.LOADING;
				self._result = null;
				self._error = null;
				const mimeType = typeof blob.type === 'string' ? blob.type : '';
				Promise.resolve()
					.then(() => blob.arrayBuffer())
					.then(
						(buf) => {
							if (this._hostReadToken !== token) return;
							const vblob = new VirtualBlob([new Uint8Array(buf)], {
								type: mimeType,
							});
							// Reset to EMPTY so super._startRead accepts the converted VirtualBlob
							// and reuses all event/encoding logic identically.
							self._readyState = VirtualFileReader.EMPTY;
							invokeSuper(vblob);
						},
						(err: unknown) => {
							if (this._hostReadToken !== token) return;
							self._error = createBridgeDOMException(
								err instanceof Error
									? err.message
									: 'Failed to read host Blob.',
								'NotReadableError',
							);
							self._result = null;
							self._readyState = VirtualFileReader.DONE;
							this.dispatchEvent(
								new VirtualProgressEvent('error', {
									lengthComputable: false,
									loaded: 0,
									total: 0,
								}),
							);
							this.dispatchEvent(
								new VirtualProgressEvent('loadend', {
									lengthComputable: false,
									loaded: 0,
									total: 0,
								}),
							);
						},
					);
			}

			override readAsArrayBuffer(blob: VirtualBlob): void {
				this._readHostBlob(blob, (vb) => super.readAsArrayBuffer(vb));
			}

			override readAsText(blob: VirtualBlob, encoding = 'utf-8'): void {
				this._readHostBlob(blob, (vb) => super.readAsText(vb, encoding));
			}

			override readAsDataURL(blob: VirtualBlob): void {
				this._readHostBlob(blob, (vb) => super.readAsDataURL(vb));
			}

			override readAsBinaryString(blob: VirtualBlob): void {
				this._readHostBlob(blob, (vb) => super.readAsBinaryString(vb));
			}

			override abort(): void {
				this._hostReadToken++;
				super.abort();
			}
		}
		markNativePrototype(BridgeFileReader, 'FileReader');
		cachedBridgeFileReader = BridgeFileReader;
		return BridgeFileReader;
	};
	Object.defineProperty(target, 'FileReader', {
		configurable: true,
		enumerable: false,
		get() {
			const ctor = getBridgeFileReader();
			defineGlobal(target, 'FileReader', ctor);
			return ctor;
		},
		set(value) {
			defineGlobal(target, 'FileReader', value);
		},
	});

	// Enhanced CSS namespace with modern CSS.supports(prop, val) & conditionText accuracy.
	const supportsEnhancedPropVal = (prop: string, val: string): boolean => {
		const p = String(prop).trim();
		const v = String(val).trim();
		if (!p || !v) return false;
		const lowerProp = p.toLowerCase();
		let unprefixed = lowerProp;
		if (lowerProp.charCodeAt(0) === 45) {
			const c1 = lowerProp.charCodeAt(1);
			if (c1 === 119 && lowerProp.startsWith('-webkit-')) {
				unprefixed = lowerProp.slice(8);
			} else if (c1 === 109) {
				if (lowerProp.startsWith('-moz-')) unprefixed = lowerProp.slice(5);
				else if (lowerProp.startsWith('-ms-')) unprefixed = lowerProp.slice(4);
			} else if (c1 === 111 && lowerProp.startsWith('-o-')) {
				unprefixed = lowerProp.slice(3);
			}
		}
		let lowerVal = v.toLowerCase();
		if (lowerVal.includes('!')) {
			let end = lowerVal.length;
			while (end > 0) {
				const c = lowerVal.charCodeAt(end - 1);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 12 ||
					c === 11
				) {
					end--;
				} else {
					break;
				}
			}
			if (end > 0 && lowerVal.charCodeAt(end - 1) >= 128) {
				lowerVal = lowerVal.replace(IMPORTANT_CSS_SUFFIX_RE, '');
			} else if (end >= 10 && lowerVal.startsWith('!important', end - 10)) {
				let start = end - 10;
				while (start > 0) {
					const c = lowerVal.charCodeAt(start - 1);
					if (
						c === 32 ||
						c === 9 ||
						c === 10 ||
						c === 13 ||
						c === 12 ||
						c === 11
					) {
						start--;
					} else {
						break;
					}
				}
				lowerVal =
					start > 0 && lowerVal.charCodeAt(start - 1) >= 128
						? lowerVal.replace(IMPORTANT_CSS_SUFFIX_RE, '')
						: lowerVal.slice(0, start);
			}
		}
		if (!lowerVal) return false;
		if (!isCssWideKeyword(lowerVal) && !lowerVal.includes('var(')) {
			const enumOk = checkEnumCssValue(unprefixed, lowerVal);
			if (enumOk !== null) return enumOk;
		}
		if (VirtualCSS.supports(p, v)) return true;
		if (
			EXTRA_SUPPORTED_CSS_PROPS.has(lowerProp) ||
			(unprefixed !== lowerProp && EXTRA_SUPPORTED_CSS_PROPS.has(unprefixed))
		) {
			// Ensure balanced delimiters and no stray braces/semicolons
			let depth = 0;
			for (let i = 0; i < v.length; i++) {
				const c = v[i];
				if (c === '(') depth++;
				else if (c === ')') {
					depth--;
					if (depth < 0) return false;
				} else if (c === '{' || c === '}' || c === ';') {
					return false;
				}
			}
			return depth === 0;
		}
		return false;
	};
	const splitCssCondition = (input: string, kw: 'and' | 'or'): string[] => {
		const parts: string[] = [];
		let depth = 0;
		let start = 0;
		const needle = ` ${kw} `;
		const lower = input.toLowerCase();
		for (let i = 0; i < input.length; i++) {
			const c = input[i];
			if (c === '(') depth++;
			else if (c === ')') depth = Math.max(0, depth - 1);
			else if (depth === 0 && lower.startsWith(needle, i)) {
				parts.push(input.slice(start, i).trim());
				i += needle.length - 1;
				start = i + 1;
			}
		}
		if (parts.length > 0) parts.push(input.slice(start).trim());
		return parts;
	};
	const evalEnhancedCondition = (raw: string): boolean => {
		const expr = raw.trim();
		if (!expr) return false;
		const orParts = splitCssCondition(expr, 'or');
		if (orParts.length > 1) return orParts.some(evalEnhancedCondition);
		const andParts = splitCssCondition(expr, 'and');
		if (andParts.length > 1) return andParts.every(evalEnhancedCondition);
		const exprC0 = expr.charCodeAt(0) | 32;
		if (isNotCondition(expr)) {
			let ni = 4;
			while (ni < expr.length) {
				const c = expr.charCodeAt(ni);
				if (c === 32 || (c >= 9 && c <= 13)) ni++;
				else if (c > 127 && /\s/.test(expr[ni])) ni++;
				else break;
			}
			return !evalEnhancedCondition(expr.slice(ni));
		}
		if (isSelectorCall(expr) && expr.endsWith(')')) {
			const inner = expr.slice(expr.indexOf('(') + 1, -1).trim();
			if (!inner || isBadSelectorInner(inner)) return false;
			return VirtualCSS.supports(expr);
		}
		if (expr.startsWith('(') && expr.endsWith(')')) {
			const inner = expr.slice(1, -1).trim();
			const innerC0 = inner.length > 0 ? inner.charCodeAt(0) | 32 : 0;
			if (
				inner.startsWith('(') ||
				isNotCondition(inner) ||
				isSelectorCall(inner) ||
				splitCssCondition(inner, 'and').length > 1 ||
				splitCssCondition(inner, 'or').length > 1
			) {
				return evalEnhancedCondition(inner);
			}
			const colon = inner.indexOf(':');
			if (colon === -1) return false;
			return supportsEnhancedPropVal(
				inner.slice(0, colon),
				inner.slice(colon + 1),
			);
		}
		const colon = expr.indexOf(':');
		if (colon !== -1) {
			return supportsEnhancedPropVal(
				expr.slice(0, colon),
				expr.slice(colon + 1),
			);
		}
		return false;
	};
	const enhancedCSS = {
		escape: VirtualCSS.escape,
		supports(conditionOrProperty: string, value?: string): boolean {
			if (arguments.length >= 2 && value !== undefined) {
				return supportsEnhancedPropVal(conditionOrProperty, value);
			}
			return evalEnhancedCondition(String(conditionOrProperty));
		},
	};
	markNativeObject(enhancedCSS, 'CSS');
	defineGlobal(target, 'CSS', enhancedCSS);

	// Ensure built-in elements created via doc.createElement (including parseHTML)
	// receive their bridge prototypes so instanceof and tag-specific APIs match browsers.
	const builtInProtoByTag = new Map<string, object>([
		['html', BridgeHTMLHtmlElement.prototype],
		['head', BridgeHTMLHeadElement.prototype],
		['body', BridgeHTMLBodyElement.prototype],
		['div', BridgeHTMLDivElement.prototype],
		['span', BridgeHTMLSpanElement.prototype],
		['p', BridgeHTMLParagraphElement.prototype],
		['button', BridgeHTMLButtonElement.prototype],
		['img', BridgeHTMLImageElement.prototype],
		['link', BridgeHTMLLinkElement.prototype],
		['style', BridgeHTMLStyleElement.prototype],
		['meta', BridgeHTMLMetaElement.prototype],
		['title', BridgeHTMLTitleElement.prototype],
		['select', BridgeHTMLSelectElement.prototype],
		['option', BridgeHTMLOptionElement.prototype],
		['textarea', BridgeHTMLTextAreaElement.prototype],
		['table', BridgeHTMLTableElement.prototype],
		['ul', BridgeHTMLUListElement.prototype],
		['ol', BridgeHTMLOListElement.prototype],
		['li', BridgeHTMLLIElement.prototype],
		['slot', BridgeHTMLSlotElement.prototype],
		['dialog', BridgeHTMLDialogElement.prototype],
		['details', BridgeHTMLDetailsElement.prototype],
		['h1', BridgeHTMLHeadingElement.prototype],
		['h2', BridgeHTMLHeadingElement.prototype],
		['h3', BridgeHTMLHeadingElement.prototype],
		['h4', BridgeHTMLHeadingElement.prototype],
		['h5', BridgeHTMLHeadingElement.prototype],
		['h6', BridgeHTMLHeadingElement.prototype],
		['label', BridgeHTMLLabelElement.prototype],
		['input', BridgeHTMLInputElement.prototype],
		['a', BridgeHTMLAnchorElement.prototype],
		['form', BridgeHTMLFormElement.prototype],
		['script', BridgeHTMLScriptElement.prototype],
		['iframe', BridgeHTMLIFrameElement.prototype],
		['canvas', BridgeHTMLCanvasElement.prototype],
		['template', BridgeHTMLTemplateElement.prototype],
		['source', BridgeHTMLSourceElement.prototype],
		['track', BridgeHTMLTrackElement.prototype],
		['fieldset', BridgeHTMLFieldSetElement.prototype],
		['legend', BridgeHTMLLegendElement.prototype],
		['optgroup', BridgeHTMLOptGroupElement.prototype],
		['datalist', BridgeHTMLDataListElement.prototype],
		['progress', BridgeHTMLProgressElement.prototype],
		['meter', BridgeHTMLMeterElement.prototype],
		['output', BridgeHTMLOutputElement.prototype],
		['pre', BridgeHTMLPreElement.prototype],
		['q', BridgeHTMLQuoteElement.prototype],
		['blockquote', BridgeHTMLQuoteElement.prototype],
		['br', BridgeHTMLBRElement.prototype],
		['hr', BridgeHTMLHRElement.prototype],
		['ins', BridgeHTMLModElement.prototype],
		['del', BridgeHTMLModElement.prototype],
		['tr', BridgeHTMLTableRowElement.prototype],
		['td', BridgeHTMLTableCellElement.prototype],
		['th', BridgeHTMLTableCellElement.prototype],
		['tbody', BridgeHTMLTableSectionElement.prototype],
		['thead', BridgeHTMLTableSectionElement.prototype],
		['tfoot', BridgeHTMLTableSectionElement.prototype],
		['dl', BridgeHTMLDListElement.prototype],
		['menu', BridgeHTMLMenuElement.prototype],
		['base', BridgeHTMLBaseElement.prototype],
		['param', BridgeHTMLParamElement.prototype],
		['object', BridgeHTMLObjectElement.prototype],
		['embed', BridgeHTMLEmbedElement.prototype],
		['picture', BridgeHTMLPictureElement.prototype],
		['map', BridgeHTMLMapElement.prototype],
		['area', BridgeHTMLAreaElement.prototype],
		['time', BridgeHTMLTimeElement.prototype],
		['data', BridgeHTMLDataElement.prototype],
		['video', VirtualHTMLVideoElement.prototype],
		['audio', VirtualHTMLAudioElement.prototype],
	]);
	const svgBuiltInProtoByTag = new Map<string, object>([
		['svg', VirtualSVGSVGElement.prototype],
		['path', VirtualSVGPathElement.prototype],
		['circle', VirtualSVGCircleElement.prototype],
		['rect', VirtualSVGRectElement.prototype],
		['line', VirtualSVGLineElement.prototype],
		['polygon', VirtualSVGPolygonElement.prototype],
		['polyline', VirtualSVGPolygonElement.prototype],
		['g', VirtualSVGGElement.prototype],
		['defs', VirtualSVGDefsElement.prototype],
		['use', VirtualSVGUseElement.prototype],
		['text', VirtualSVGTextElement.prototype],
		['tspan', VirtualSVGTextElement.prototype],
		['ellipse', VirtualSVGGraphicsElement.prototype],
		['image', VirtualSVGGraphicsElement.prototype],
		['foreignobject', VirtualSVGGraphicsElement.prototype],
		['symbol', VirtualSVGGraphicsElement.prototype],
	]);
	if (
		!Object.prototype.hasOwnProperty.call(
			VirtualSVGElement.prototype,
			'className',
		)
	) {
		const svgClassNameCache = new WeakMap<
			VirtualElement,
			VirtualSVGAnimatedString
		>();
		Object.defineProperty(VirtualSVGElement.prototype, 'className', {
			configurable: true,
			enumerable: true,
			get(this: VirtualElement) {
				let anim = svgClassNameCache.get(this);
				if (!anim) {
					anim = new VirtualSVGAnimatedString(this);
					svgClassNameCache.set(this, anim);
				}
				return anim;
			},
			set(this: VirtualElement, value: unknown) {
				if (value instanceof VirtualSVGAnimatedString) {
					this.setAttribute('class', value.baseVal);
					return;
				}
				this.setAttribute('class', String(value ?? ''));
			},
		});
	}
	const enhanceBuiltInElement = (el: VirtualElement): void => {
		if (upgradedElements.has(el)) return;
		const tag = el.localName;
		if (tag === 'iframe' && el instanceof VirtualHTMLIFrameElement) return;
		const isSvgNs = el.namespaceURI === 'http://www.w3.org/2000/svg';
		const targetProto = isSvgNs
			? (svgBuiltInProtoByTag.get(tag) ?? VirtualSVGElement.prototype)
			: (builtInProtoByTag.get(tag) ??
				svgBuiltInProtoByTag.get(tag) ??
				(SVG_TAGS.has(tag)
					? VirtualSVGElement.prototype
					: BridgeHTMLElement.prototype));
		if (Object.getPrototypeOf(el) !== targetProto) {
			Object.setPrototypeOf(el, targetProto);
		}
	};
	const enhanceBuiltInTree = (node: VirtualNode): void => {
		if (node instanceof VirtualElement) {
			enhanceBuiltInElement(node);
			if (node.localName === 'template' && node.content) {
				enhanceBuiltInTree(node.content);
			}
			if (node._vdomShadowRoot) {
				enhanceBuiltInTree(node._vdomShadowRoot);
			}
		}
		for (let i = 0; i < node.childNodes.length; i++) {
			enhanceBuiltInTree(node.childNodes[i]);
		}
	};
	doc._onElementCreated = (el) => {
		enhanceBuiltInElement(el);
		if (
			doc._inertTemplateDepth === 0 &&
			doc._inHtmlParseDepth === 0 &&
			customElementDefs.has(el.localName)
		) {
			upgradeElement(el);
		}
	};
	doc._onParsedElementsReady = (elements) => {
		if (disposed || customElementDefs.size === 0) return;
		for (let i = 0; i < elements.length; i++) {
			const el = elements[i];
			if (customElementDefs.has(el.localName) && !upgradedElements.has(el)) {
				upgradeElement(el, el.isConnected);
			}
		}
	};
	enhanceSubDocument = (subDoc: VirtualDocument): VirtualDocument => {
		subDoc._onElementCreated = (el) => {
			if (!disposed) {
				enhanceBuiltInElement(el);
			}
		};
		if (!Object.getOwnPropertyDescriptor(subDoc, 'styleSheets')) {
			const subStyleSheetList = new BridgeStyleSheetList(() =>
				collectDocumentStyleSheets(subDoc),
			);
			Object.defineProperty(subDoc, 'styleSheets', {
				configurable: true,
				enumerable: true,
				get: () => subStyleSheetList,
			});
		}
		enhanceBuiltInTree(subDoc);
		return subDoc;
	};
	doc._onInertDocumentCreated = (subDoc) => {
		if (!disposed) {
			enhanceSubDocument(subDoc);
		}
	};
	if (options.onTitleChange) {
		doc._onTitleChange = (title) => {
			options.onTitleChange?.(title);
		};
	}
	const reportedAdSlots = new WeakSet<VirtualElement>();
	const hasAdSlotAncestor = (el: VirtualElement): boolean => {
		let cur: VirtualNode | null = el.parentNode;
		while (cur) {
			if (cur instanceof VirtualShadowRoot) {
				cur = cur.host;
				continue;
			}
			if (cur instanceof VirtualElement) {
				if (reportedAdSlots.has(cur) || detectAdSlotElement(cur) !== null) {
					return true;
				}
			}
			cur = cur.parentNode;
		}
		return false;
	};
	const checkAdSlot = (el: VirtualElement): void => {
		if (!options.onAdSlot || reportedAdSlots.has(el)) return;
		const selector = detectAdSlotElement(el);
		if (!selector) return;
		if (hasAdSlotAncestor(el)) return;
		reportedAdSlots.add(el);
		options.onAdSlot({
			element: el,
			nodeId: el.nodeId,
			selector,
			tagName: el.tagName,
			id: el.id,
			className:
				typeof el.className === 'string'
					? el.className
					: (el.getAttribute('class') ?? ''),
		});
	};
	if (options.onAdSlot) {
		doc._onAdSlotCandidate = checkAdSlot;
		const scanAdSlots = (node: VirtualNode): void => {
			if (node instanceof VirtualElement) checkAdSlot(node);
			for (let i = 0; i < node.childNodes.length; i++) {
				scanAdSlots(node.childNodes[i]);
			}
		};
		scanAdSlots(doc);
	}
	enhanceBuiltInTree(doc);
	syncFrameWindowSlots();

	// Wire stack URL provider, window event integration, and hide Worker globals.
	doc._setStackUrlProvider(() => currentUrl);
	windowEvents._setStackUrlProvider(() => currentUrl);
	windowEvents._setCurrentTargetOverride(
		windowProxy as unknown as VirtualEventTarget,
	);
	doc._setWindowIntegration(windowEvents, windowProxy, documentProxy);
	// Ensure BridgeHTMLElement.prototype exposes the real click() and Popover API
	// descriptors before WorkerBrowserParityApis installs fallbacks.
	const clickDesc = Object.getOwnPropertyDescriptor(
		VirtualHTMLElement.prototype,
		'click',
	);
	if (
		clickDesc &&
		!Object.getOwnPropertyDescriptor(BridgeHTMLElement.prototype, 'click')
	) {
		Object.defineProperty(BridgeHTMLElement.prototype, 'click', clickDesc);
	}
	for (const popProp of [
		'popover',
		'showPopover',
		'hidePopover',
		'togglePopover',
	] as const) {
		const desc = Object.getOwnPropertyDescriptor(
			VirtualElement.prototype,
			popProp,
		);
		if (
			desc &&
			!Object.getOwnPropertyDescriptor(BridgeHTMLElement.prototype, popProp)
		) {
			Object.defineProperty(BridgeHTMLElement.prototype, popProp, desc);
		}
	}
	installWorkerBrowserParityApis({
		target,
		currentUrl: () => currentUrl,
		documentProxy: documentProxy as unknown as Record<string, unknown>,
		documentProto: VirtualDocument.prototype,
		nodeProto: VirtualNode.prototype,
		elementProto: VirtualElement.prototype,
		htmlElementProto: BridgeHTMLElement.prototype,
		navigatorObj,
		locationObj,
		historyObj,
		screenObj,
		performanceObj,
	});
	// Guest code sees `Document.prototype === BridgeHTMLDocument.prototype`.
	// Mirror `VirtualDocument.prototype` own descriptors onto it so
	// `Object.getOwnPropertyDescriptor(Document.prototype, 'currentScript')`
	// (and cookie/URL/scripts/etc.) returns the real descriptor.
	for (const key of Object.getOwnPropertyNames(VirtualDocument.prototype)) {
		if (key === 'constructor') continue;
		if (Object.getOwnPropertyDescriptor(BridgeHTMLDocument.prototype, key)) {
			continue;
		}
		const desc = Object.getOwnPropertyDescriptor(
			VirtualDocument.prototype,
			key,
		);
		if (desc) Object.defineProperty(BridgeHTMLDocument.prototype, key, desc);
	}
	// Ensure HTMLElement.prototype on* IDL properties delegate to VirtualEventTarget's
	// real inline/IDL event handler dispatch rather than parity no-op stubs.
	installGlobalEventHandlerProperties(BridgeHTMLElement.prototype, true);
	hideWorkerGlobals(target);

	// Mark Window tag and all bridged global functions/accessors on target
	// without triggering lazy property getters.
	markNativeObject(target, 'Window');
	captureVdomProtoBaselines();
	activeDomBridgeCount++;

	return {
		document: documentProxy,
		windowProxy,
		setCurrentScript(script: VirtualElement | null): void {
			currentScript = script;
		},
		setViewport(width: number, height: number, dpr?: number): void {
			viewportWidth = width;
			viewportHeight = height;
			if (dpr !== undefined) devicePixelRatio = dpr;
			styleEngine.setMediaEnv({ width, height, dpr: devicePixelRatio });
			const mqSize = trackedMediaQueries.size;
			if (mqSize > 0) {
				if (mqSize === 1) {
					const entry = trackedMediaQueries.values().next().value;
					if (entry) {
						const nextMatches = entry.evalMatches();
						if (nextMatches !== entry.lastMatches) {
							entry.lastMatches = nextMatches;
							const ev = new VirtualEvent('change');
							Object.defineProperties(ev, {
								media: { value: entry.mql.media, enumerable: true },
								matches: { value: nextMatches, enumerable: true },
							});
							try {
								entry.mqlEvents.dispatchEvent(ev);
							} catch {
								// Isolate MediaQueryList listener errors during viewport updates.
							}
							try {
								entry.mql.onchange?.call(entry.mql, ev);
							} catch {
								// Isolate MediaQueryList onchange handler errors during viewport updates.
							}
						}
					}
				} else {
					const mqCount = trackedMediaQueries.size;
					if (mqCount === 0) {
						// no tracked media queries
					} else {
						const list =
							mqCount === 1
								? [trackedMediaQueries.values().next().value!]
								: Array.from(trackedMediaQueries);
						for (let i = 0; i < list.length; i++) {
							const entry = list[i];
							const nextMatches = entry.evalMatches();
							if (nextMatches === entry.lastMatches) continue;
							entry.lastMatches = nextMatches;
							const ev = new VirtualEvent('change');
							Object.defineProperties(ev, {
								media: { value: entry.mql.media, enumerable: true },
								matches: { value: nextMatches, enumerable: true },
							});
							try {
								entry.mqlEvents.dispatchEvent(ev);
							} catch {
								// Isolate MediaQueryList listener errors during viewport updates.
							}
							try {
								entry.mql.onchange?.call(entry.mql, ev);
							} catch {
								// Isolate MediaQueryList onchange handler errors during viewport updates.
							}
						}
					}
				}
			}
			scheduleLayoutObserverPoll();
		},
		notifyLayoutChanged(): void {
			scheduleLayoutObserverPoll();
		},
		setScroll(x: number, y: number): void {
			scrollX = Number.isFinite(x) && x > 0 ? x : 0;
			scrollY = Number.isFinite(y) && y > 0 ? y : 0;
			doc.documentElement?._syncHostScroll(scrollX, scrollY);
		},
		setUrl(url: string): void {
			updateUrlState(url);
		},
		setHasOpener(nextHasOpener: boolean): void {
			hasOpener = Boolean(nextHasOpener);
			if (!hasOpener) {
				openerClosed = true;
			}
		},
		notifyPopupClosed(popupId: string): void {
			const entry = popupsById.get(popupId);
			if (entry) {
				entry.setClosed(true);
			}
		},
		notifyPopupNavigated(popupId: string, url: string): void {
			const entry = popupsById.get(popupId);
			if (entry) {
				entry.setUrl(url);
			}
		},
		dispatchPopupMessage(
			popupId: string,
			data: unknown,
			sourceOrigin = currentOrigin,
		): void {
			if (disposed) return;
			const entry = popupsById.get(popupId);
			const ev = createMessageEvent(
				'message',
				safeClone(data),
				sourceOrigin,
				entry?.proxy ?? null,
			);
			windowEvents.dispatchEvent(ev);
		},
		dispatchOpenerMessage(data: unknown, sourceOrigin = currentOrigin): void {
			if (disposed) return;
			const source = options.opener ?? (hasOpener ? getOpenerProxy() : null);
			const ev = createMessageEvent(
				'message',
				safeClone(data),
				sourceOrigin,
				source,
			);
			windowEvents.dispatchEvent(ev);
		},
		resolveBlobUrl(url: string): Blob | undefined {
			return objectUrlBlobs.get(url);
		},
		dispatchBroadcast(channel: string, data: unknown): void {
			if (disposed) return;
			for (const ch of openBroadcastChannels) {
				if (ch.name === channel) {
					ch._deliver(safeClone(data));
				}
			}
		},
		dispatchMessage(
			data: unknown,
			sourceOrigin = currentOrigin,
			source: unknown = null,
			ports: readonly unknown[] = [],
		): void {
			if (disposed) return;
			const ev = createMessageEvent(
				'message',
				safeClone(data),
				sourceOrigin,
				source,
				ports,
			);
			windowEvents.dispatchEvent(ev);
		},
		getIFrameContentWindowById(nodeId: number): unknown {
			const node = doc.getNodeById(nodeId);
			if (node instanceof VirtualElement && node.localName === 'iframe') {
				return getIFrameContentWindow(node);
			}
			return null;
		},
		getParentWindowProxy(): unknown {
			return parentWindowProxy;
		},
		getSiblingWindowProxy(nodeId: number): unknown {
			const existing = siblingWindowProxies.get(nodeId);
			if (existing) return existing;
			const siblings = options.getSiblingFrames?.() ?? [];
			const found = siblings.find((s) => s.nodeId === nodeId);
			return getOrCreateSiblingProxy(
				nodeId,
				found?.name ?? '',
				found?.origin ?? currentOrigin,
			);
		},
		handleForwardedEvent,
		releaseCanvas(nodeId: number): void {
			graphicsMediaApis.releaseCanvas?.(nodeId);
		},
		isLayoutObserved(nodeId: number): boolean {
			return (observedResizeNodeCounts.get(nodeId) ?? 0) > 0;
		},
		markLayoutDirty(nodeId: number): void {
			if (disposed || nodeId <= 0) return;
			trackedLayoutVersion = doc._layoutMutationVersion;
			dirtyLayoutNodes?.add(nodeId);
			syncCache?.delete(nodeId);
		},
		markLayoutCleanVersion(): void {
			if (disposed) return;
			trackedLayoutVersion = doc._layoutMutationVersion;
		},
		syncHostImageState(
			nodeId: number,
			imgState: {
				loaded: boolean;
				naturalWidth: number;
				naturalHeight: number;
				src?: string;
			},
		): void {
			if (disposed || nodeId <= 0) return;
			const node = doc.getNodeById(nodeId);
			if (!(node instanceof VirtualElement) || node.localName !== 'img') {
				return;
			}
			const incomingSrc = imgState.src ?? node.getAttribute('src') ?? '';
			const prevSynced = hostImageSyncedStates.get(node);
			if (
				prevSynced &&
				prevSynced.loaded === imgState.loaded &&
				prevSynced.src === incomingSrc
			) {
				return;
			}
			let state = imageLoadStates.get(node);
			// Avoid duplicate load events when the worker already loaded the same src.
			if (
				imgState.loaded &&
				state &&
				state.complete &&
				state.naturalWidth > 0 &&
				state.naturalHeight > 0 &&
				state.currentSrc &&
				(!incomingSrc ||
					state.currentSrc === incomingSrc ||
					state.currentSrc.endsWith(incomingSrc) ||
					incomingSrc.endsWith(state.currentSrc))
			) {
				hostImageSyncedStates.set(node, { loaded: true, src: incomingSrc });
				return;
			}
			const currentAttrSrc = node.getAttribute('src') ?? '';
			const matchesCurrentSrcAttr =
				imgState.loaded &&
				Boolean(currentAttrSrc) &&
				Boolean(incomingSrc) &&
				(incomingSrc === currentAttrSrc ||
					incomingSrc.endsWith(currentAttrSrc) ||
					currentAttrSrc.endsWith(incomingSrc));
			if (
				!matchesCurrentSrcAttr &&
				imgState.src &&
				state &&
				state.currentSrc &&
				state.currentSrc !== imgState.src &&
				state.decodePromise !== null
			) {
				return;
			}
			if (!state) {
				state = {
					gen: 0,
					naturalWidth: 0,
					naturalHeight: 0,
					complete: false,
					currentSrc: '',
					bitmap: null,
					decodePromise: null,
				};
				imageLoadStates.set(node, state);
			}
			state.gen++;
			const w = imgState.loaded
				? Math.max(0, Math.round(imgState.naturalWidth))
				: 0;
			const h = imgState.loaded
				? Math.max(0, Math.round(imgState.naturalHeight))
				: 0;
			state.naturalWidth = w;
			state.naturalHeight = h;
			state.complete = true;
			state.currentSrc = imgState.loaded ? incomingSrc : '';
			state.decodePromise = null;
			(node as unknown as Record<string, unknown>)._naturalWidth = w;
			(node as unknown as Record<string, unknown>)._naturalHeight = h;
			hostImageSyncedStates.set(node, {
				loaded: imgState.loaded,
				src: incomingSrc,
			});
			node.dispatchEvent(
				new VirtualEvent(imgState.loaded ? 'load' : 'error', {
					bubbles: false,
					cancelable: false,
				}),
			);
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			doc._onElementCreated = null;
			doc._onTitleChange = null;
			doc._onAdSlotCandidate = null;
			doc._onRequestPointerLock = null;
			doc._onExitPointerLock = null;
			doc._onRequestFullscreen = null;
			doc._onExitFullscreen = null;
			doc._onScrollTo = null;
			doc._onScrollIntoView = null;
			unsubMediaEvents?.();
			unsubWsEvents?.();
			unsubWsEvents = null;
			for (const [wsId, ws] of openWebSockets) {
				ws.readyState = 3;
				try {
					options.wsBridge?.close(wsId, 1001, 'dispose');
				} catch {
					// Ignore bridge errors during dispose.
				}
			}
			openWebSockets.clear();
			setDocumentAnchorHook(doc, null);
			setDocumentFormSubmitHook(doc, null);
			setDocumentIFrameResolver(doc, null);
			VirtualEventTarget._unbindTargetAlias(target);
			if (windowProxy && typeof windowProxy === 'object') {
				VirtualEventTarget._unbindTargetAlias(windowProxy);
			}
			for (const rec of childIFrames.values()) {
				try {
					rec.dispose();
				} catch {
					// Ignore child iframe dispose errors.
				}
			}
			childIFrames.clear();
			for (const popup of openedPopups) {
				try {
					popup.dispose();
				} catch {
					// Ignore popup dispose errors.
				}
			}
			openedPopups.clear();
			popupsById.clear();
			openerProxy = null;
			for (const key of ownedFrameWindowKeys) {
				try {
					Reflect.deleteProperty(target, key);
				} catch {
					// Ignore non-configurable frame keys.
				}
			}
			ownedFrameWindowKeys.clear();
			objectUrlBlobs.clear();
			if (options.geometryCache) {
				if (!options.geometryCache.isShared) {
					options.geometryCache.clearAll();
				} else {
					options.geometryCache.clearOverflow();
				}
			}
			for (const bitmap of ownedImageBitmaps) {
				try {
					bitmap.close();
				} catch {
					// Ignore close errors.
				}
			}
			ownedImageBitmaps.clear();
			if (observerPollTimer !== null) {
				clearInterval(observerPollTimer);
				observerPollTimer = null;
			}
			if (activeResizeObservers.size > 0) {
				for (const obs of activeResizeObservers) {
					try {
						obs.disconnect();
					} catch {
						// Ignore observer disconnect errors.
					}
				}
				activeResizeObservers.clear();
			}
			if (activeIntersectionObservers.size > 0) {
				for (const obs of activeIntersectionObservers) {
					try {
						obs.disconnect();
					} catch {
						// Ignore observer disconnect errors.
					}
				}
				activeIntersectionObservers.clear();
			}
			observedResizeNodeCounts.clear();
			siblingWindowProxies.clear();
			trackedMediaQueries.clear();
			for (const ch of openBroadcastChannels) {
				try {
					ch.close();
				} catch {
					// Ignore close errors during dispose.
				}
			}
			openBroadcastChannels.clear();
			for (const ctrl of activeXhrControllers) {
				try {
					ctrl.abort();
				} catch {
					// Ignore abort errors during dispose.
				}
			}
			activeXhrControllers.clear();
			for (const id of ownedTimers) {
				nativeClearTimeout(id);
			}
			ownedTimers.clear();
			for (const id of ownedIntervals) {
				nativeClearInterval(id);
			}
			ownedIntervals.clear();
			for (const hook of rafTeardownHooks) {
				try {
					hook();
				} catch {
					// Ignore rAF teardown hook errors.
				}
			}
			rafTeardownHooks.length = 0;
			if (typeof globalThis.cancelAnimationFrame === 'function') {
				for (const id of ownedRafs) {
					globalThis.cancelAnimationFrame(id);
				}
			}
			ownedRafs.clear();
			syncCache?.clear();
			dirtyLayoutNodes?.clear();
			doc.setGeometryReader(null);
			doc._setWindowIntegration(null, null, null);
			fallbackCookies.clear();
			customElementDefs.clear();
			customElementObserved.clear();
			customElementWaiters.clear();
			pendingCustomElementsByTag.clear();
			perfEntries.length = 0;
			historyStack.length = 0;
			historyDispatchByObject.delete(historyObj);
			try {
				platformApis.dispose();
			} catch {
				// Ignore platform APIs dispose errors.
			}
			try {
				graphicsMediaApis.dispose();
			} catch {
				// Ignore graphics/media APIs dispose errors.
			}
			doc.setCustomElementHooks(null);
			try {
				activeViewTransition?.skipTransition();
			} catch {
				// Ignore view transition skip errors during dispose.
			}
			activeViewTransition = null;
			documentSelection = null;
			windowEvents._clearListeners();
			activeDomBridgeCount = Math.max(0, activeDomBridgeCount - 1);
			if (activeDomBridgeCount === 0) {
				restoreVdomProtoBaselines();
			}
		},
	};
}

/**
 * Convenience helper that binds a VirtualDocument + ScopedStyleEngine + Web
 * Platform globals into an existing StompRealm via `realm.installGlobals`.
 */
export function bindWorkerDomToRealm(
	realm: StompRealm,
	options: WorkerDomBridgeOptions,
): WorkerDomBridgeHandle {
	let handle!: WorkerDomBridgeHandle;
	realm.installGlobals((globalObject) => {
		handle = installWorkerDomGlobals(globalObject, options);
	});
	return handle;
}
