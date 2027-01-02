// No-iframe <stomp-viewport> host controller: mounts into a closed ShadowRoot,
// applies adoptedStyleSheets + CSS containment + root style reset, flushes
// batched MutationRing commands on requestAnimationFrame, forwards user events
// back to the virtual document, and disposes cleanly with zero side effects on
// module import.

import {
	compileFilter,
	type CompiledFilter,
	type Dom as ProceduralDom,
} from '../blocker/procedural';
import { fastCanonicalOrigin } from '../urlShape';
import {
	coalesceMutationBatch,
	decodeMutationBatch,
	LayoutGeometryCache,
	MUTATION_OP,
	MutationRing,
	type MutationCommand,
} from './MutationRing';
import {
	buildHostResetCSS,
	evaluateMediaQuery,
	makeSafeCssPrefix,
	namespaceCustomPropertiesInValue,
	namespaceCustomPropertyName,
	parseDeclarations,
	resolveRootFontSizeForRem,
	rewriteAnimationValue,
	rewriteCssUrls,
	rewriteFontFamilyValue,
	rewriteFontShorthandValue,
	scopeCSS,
	scopeRemUnitsInValue,
	scopeViewportUnitsInValue,
	type MediaQueryEnv,
} from './ScopedCSS';
import {
	VirtualCustomEvent,
	VirtualDocument,
	VirtualEvent,
	type DocumentMutationEvent,
} from './VirtualDOM';
import {
	copyIframePresentationAttributes,
	syncIframePresentationAttribute,
} from './workerWidgetBridge';

function isHttpOrHttps(s: string): boolean {
	if (s.length < 7 || s.charCodeAt(0) !== 104) return false;
	if (
		s.charCodeAt(1) !== 116 ||
		s.charCodeAt(2) !== 116 ||
		s.charCodeAt(3) !== 112
	)
		return false;
	const c4 = s.charCodeAt(4);
	if (c4 === 115) {
		return (
			s.length >= 8 &&
			s.charCodeAt(5) === 58 &&
			s.charCodeAt(6) === 47 &&
			s.charCodeAt(7) === 47
		);
	}
	return c4 === 58 && s.charCodeAt(5) === 47 && s.charCodeAt(6) === 47;
}

function isSafeCssUrlTail(raw: string, start: number, end: number): boolean {
	if (end <= start || raw.charCodeAt(start) !== 47) return false;
	let prevSlash = true;
	for (let i = start + 1; i < end; i++) {
		const c = raw.charCodeAt(i);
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
		)
			return false;
		if (c === 46 && prevSlash) return false;
		prevSlash = c === 47;
	}
	return true;
}

function fastRootRelativeUrl(
	raw: string,
	base: string | undefined,
): string | null {
	if (!base) return null;
	const len = raw.length;
	if (len === 0 || raw.charCodeAt(0) !== 47) return null;
	if (len > 1 && raw.charCodeAt(1) === 47) return null;
	const hashIdx = raw.indexOf('#');
	if (hashIdx !== -1) return null;
	if (!isSafeCssUrlTail(raw, 0, len)) return null;
	const origin = fastCanonicalOrigin(base);
	if (origin === null) return null;
	return origin + raw;
}

export interface ForwardedTouchPoint {
	identifier: number;
	clientX?: number;
	clientY?: number;
	pageX?: number;
	pageY?: number;
	screenX?: number;
	screenY?: number;
	radiusX?: number;
	radiusY?: number;
	rotationAngle?: number;
	force?: number;
	targetNodeId?: number;
}

export interface ImageLoadStateEvent {
	nodeId: number;
	loaded: boolean;
	naturalWidth: number;
	naturalHeight: number;
	src: string;
}

export interface ForwardedViewportEvent {
	type: string;
	nodeId: number;
	relatedTargetNodeId?: number | null;
	bubbles: boolean;
	cancelable: boolean;
	value?: string;
	checked?: boolean;
	key?: string;
	code?: string;
	keyCode?: number;
	charCode?: number;
	which?: number;
	location?: number;
	repeat?: boolean;
	isComposing?: boolean;
	detail?: number;
	clientX?: number;
	clientY?: number;
	screenX?: number;
	screenY?: number;
	pageX?: number;
	pageY?: number;
	offsetX?: number;
	offsetY?: number;
	movementX?: number;
	movementY?: number;
	button?: number;
	buttons?: number;
	pointerId?: number;
	pointerType?: string;
	isPrimary?: boolean;
	pressure?: number;
	ctrlKey?: boolean;
	shiftKey?: boolean;
	altKey?: boolean;
	metaKey?: boolean;
	deltaX?: number;
	deltaY?: number;
	deltaZ?: number;
	deltaMode?: number;
	pointerLockNodeId?: number | null;
	fullscreenNodeId?: number | null;
	selectionStart?: number;
	selectionEnd?: number;
	inputType?: string;
	data?: string | null;
	scrollTop?: number;
	scrollLeft?: number;
	propertyName?: string;
	animationName?: string;
	elapsedTime?: number;
	pseudoElement?: string;
	newState?: string;
	oldState?: string;
	touches?: ForwardedTouchPoint[];
	targetTouches?: ForwardedTouchPoint[];
	changedTouches?: ForwardedTouchPoint[];
}

export interface LayoutSyncEntry {
	nodeId: number;
	x: number;
	y: number;
	width: number;
	height: number;
	scrollTop?: number;
	scrollLeft?: number;
	offsetTop?: number;
	offsetLeft?: number;
	offsetParentNodeId?: number | null;
	scrollWidth?: number;
	scrollHeight?: number;
	clientWidth?: number;
	clientHeight?: number;
}

export interface HostDOMStyleLike {
	setProperty(name: string, value: string, priority?: string): void;
	removeProperty(name: string): void;
	getPropertyValue?(name: string): string;
	cssText?: string;
}

export interface HostDOMNodeLike {
	readonly nodeType: number;
	textContent: string | null;
	parentNode: HostDOMNodeLike | null;
	appendChild<T extends HostDOMNodeLike>(child: T): T;
	insertBefore<T extends HostDOMNodeLike>(
		child: T,
		ref: HostDOMNodeLike | null,
	): T;
	removeChild<T extends HostDOMNodeLike>(child: T): T;
}

export interface HostDOMElementLike extends HostDOMNodeLike {
	className: string;
	style: HostDOMStyleLike;
	setAttribute(name: string, value: string): void;
	setAttributeNS?(
		namespaceURI: string | null,
		qualifiedName: string,
		value: string,
	): void;
	removeAttribute(name: string): void;
	removeAttributeNS?(namespaceURI: string | null, localName: string): void;
	getAttribute(name: string): string | null;
	hasAttribute?(name: string): boolean;
	getBoundingClientRect?: () => {
		x: number;
		y: number;
		width: number;
		height: number;
	};
	scrollTop?: number;
	scrollLeft?: number;
	value?: string;
	checked?: boolean;
	readonly ownerDocument?: HostDocumentLike | null;
	attachShadow?: (init: { mode: 'closed' }) => HostShadowRootLike;
}

export interface HostShadowRootLike {
	readonly mode: 'closed' | 'open';
	adoptedStyleSheets?: CSSStyleSheet[];
	appendChild<T extends HostDOMNodeLike>(child: T): T;
	removeChild<T extends HostDOMNodeLike>(child: T): T;
	firstChild: HostDOMNodeLike | null;
	addEventListener(
		type: string,
		listener: (ev: any) => void,
		options?: boolean | AddEventListenerOptions,
	): void;
	removeEventListener(
		type: string,
		listener: (ev: any) => void,
		options?: boolean | EventListenerOptions,
	): void;
}

export interface MeasuredNodeLayout {
	x: number;
	y: number;
	width: number;
	height: number;
	top: number;
	left: number;
	right: number;
	bottom: number;
	clientWidth: number;
	clientHeight: number;
	scrollWidth: number;
	scrollHeight: number;
	scrollTop: number;
	scrollLeft: number;
	offsetWidth: number;
	offsetHeight: number;
	offsetTop?: number;
	offsetLeft?: number;
	offsetParentNodeId?: number | null;
}

export interface HostDocumentLike {
	readonly head?: HostDOMElementLike | null;
	createElement(tagName: string): HostDOMElementLike;
	createElementNS?(
		namespaceURI: string,
		qualifiedName: string,
	): HostDOMElementLike;
	createTextNode(data: string): HostDOMNodeLike;
	createDocumentFragment?: () => HostDOMNodeLike;
	addEventListener?: (
		type: string,
		listener: (ev: any) => void,
		options?: boolean | AddEventListenerOptions,
	) => void;
	removeEventListener?: (
		type: string,
		listener: (ev: any) => void,
		options?: boolean | EventListenerOptions,
	) => void;
}

export interface HostElementLike {
	readonly ownerDocument?: HostDocumentLike | null;
	attachShadow(init: { mode: 'closed' }): HostShadowRootLike;
	dispatchEvent?: (event: unknown) => boolean;
}

export interface HostInteractEvent {
	type: string;
	instanceId: string;
	timestamp: number;
}

export interface HostOverlayRect {
	left?: number;
	top?: number;
	width?: number;
	height?: number;
}

export interface HostOverlayOptions {
	/** Optional virtual node id whose inert placeholder should be replaced inline. */
	replaceNodeId?: number;
	/** Optional explicit box geometry for overlay positioning. */
	rect?: HostOverlayRect;
	/**
	 * When true, attach a nested closed ShadowRoot `ViewportHost` on the slot
	 * immediately. When false (default), return a plain host `<div>` so callers
	 * such as `DirectLoader.mountShadow()` can attach their own closed ShadowRoot
	 * directly with zero `<iframe>` elements.
	 */
	createViewport?: boolean;
	/** Optional ViewportHost options when `createViewport` is true. */
	viewportOptions?: Partial<ViewportHostOptions>;
}

export interface HostOverlayHandle {
	readonly slotId: string;
	readonly element: HostDOMElementLike;
	readonly viewport: ViewportHost | null;
	updateRect(rect: HostOverlayRect): void;
	dispose(): void;
}

export interface HostMediaPreferences {
	colorScheme?: 'light' | 'dark';
	reducedMotion?: 'no-preference' | 'reduce';
	forcedColors?: 'none' | 'active';
	prefersContrast?: 'no-preference' | 'more' | 'less' | 'custom';
	prefersReducedTransparency?: 'no-preference' | 'reduce';
	invertedColors?: 'none' | 'inverted';
	colorGamut?: 'srgb' | 'p3' | 'rec2020';
	hover?: 'hover' | 'none';
	anyHover?: 'hover' | 'none';
	pointer?: 'fine' | 'coarse' | 'none';
	anyPointer?: 'fine' | 'coarse' | 'none';
	dpr?: number;
	devicePixelRatio?: number;
}

export interface ViewportHostOptions {
	instanceId: string;
	baseUrl?: string;
	resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	loadAssetBlobUrl?: (
		absUrl: string,
		highPriority?: boolean,
	) => Promise<string | null>;
	hostDocument?: HostDocumentLike;
	virtualDocument?: VirtualDocument;
	geometryCache?: LayoutGeometryCache;
	onLayoutSync?: (entries: LayoutSyncEntry[]) => void;
	onViewportResize?: (width: number, height: number, dpr?: number) => void;
	onCosmeticClassIds?: (classes: string[], ids: string[]) => void;
	onEvent?: (event: ForwardedViewportEvent) => void;
	onMediaEvent?: (event: Record<string, unknown>) => void;
	onImageLoadState?: (state: ImageLoadStateEvent) => void;
	onCanvasTransfer?: (nodeId: number, canvas: OffscreenCanvas) => void;
	/**
	 * Invoked when a clamped UI interaction (`pointerdown`, `mousedown`,
	 * `click`, `focusin`) hits the closed ShadowRoot boundary, allowing host
	 * shells to update split-pane focus and dismiss menus without leaking guest
	 * DOM targets.
	 */
	onHostInteract?: (event: HostInteractEvent) => void;
	forwardedEvents?: string[];
	/** Custom DOM attribute for node IDs (disabled by default; when provided, writes this attribute onto created elements). */
	nodeIdAttr?: string;
	/** Custom class for the shadow root wrapper (default `'stomp-root'`). */
	rootClass?: string;
	/** Custom class for remapped `<html>` (default `'vdom-html'`). */
	htmlClass?: string;
	/** Custom class for remapped `<body>` (default `'vdom-body'`). */
	bodyClass?: string;
	/** Namespace `--foo` custom properties per viewport (default `true`). */
	namespaceCustomProps?: boolean;
	/** Remap CSS viewport units to container query units (default `true`). */
	scopeViewportUnits?: boolean;
	/** Host preferred color scheme for viewport-scoped `@media` evaluation. */
	colorScheme?: 'light' | 'dark';
	/**
	 * When false, `ViewportHost` never calls `URL.revokeObjectURL` for blob URLs
	 * returned by `loadAssetBlobUrl` or seeded via `preloadAssetBlobUrl` (the
	 * caller owns revocation). Defaults to true.
	 */
	ownsAssetBlobUrls?: boolean;
	/**
	 * When true, a SharedArrayBuffer layout bridge is active, so eager per-frame
	 * `syncDirtyLayouts()` reads are bounded.
	 */
	syncLayoutActive?: boolean;
	/** Host reduced motion preference for viewport-scoped `@media` evaluation. */
	reducedMotion?: 'no-preference' | 'reduce';
	/** Host forced colors preference for viewport-scoped `@media` evaluation. */
	forcedColors?: 'none' | 'active';
	/** Optional host contrast preference for viewport-scoped `@media` evaluation. */
	prefersContrast?: 'no-preference' | 'more' | 'less' | 'custom';
	/** Optional host reduced-transparency preference for viewport-scoped `@media` evaluation. */
	prefersReducedTransparency?: 'no-preference' | 'reduce';
	/** Optional host inverted-colors preference for viewport-scoped `@media` evaluation. */
	invertedColors?: 'none' | 'inverted';
	/** Optional host color gamut for viewport-scoped `@media` evaluation. */
	colorGamut?: 'srgb' | 'p3' | 'rec2020';
	/** Optional primary hover capability. */
	hover?: 'hover' | 'none';
	/** Optional any-hover capability. */
	anyHover?: 'hover' | 'none';
	/** Optional primary pointer capability. */
	pointer?: 'fine' | 'coarse' | 'none';
	/** Optional any-pointer capability. */
	anyPointer?: 'fine' | 'coarse' | 'none';
	/** Initial `overflow` CSS value for `rootEl` (default `'auto'`; child iframes with `scrolling="no"` pass `'hidden'`). */
	rootOverflow?: string;
	/** Keep the root canvas background transparent instead of painting opaque Canvas/#ffffff (for ad/embed hosts). */
	transparentCanvas?: boolean;
	scheduleFrame?: (cb: () => void) => number;
	cancelFrame?: (id: number) => void;
}

function isPassiveEvent(type: string): boolean {
	return (
		type === 'wheel' ||
		type === 'touchstart' ||
		type === 'touchmove' ||
		type === 'scroll' ||
		type === 'pointerrawupdate'
	);
}

const STOP_PROPAGATION_EVENTS = new Set([
	'click',
	'auxclick',
	'dblclick',
	'mousedown',
	'mouseup',
	'pointerdown',
	'pointerup',
	'keydown',
	'keyup',
	'keypress',
	'beforeinput',
	'input',
	'change',
	'compositionstart',
	'compositionupdate',
	'compositionend',
	'submit',
	'focusin',
	'focusout',
]);

function isStopPropagationEvent(type: string): boolean {
	switch (type) {
		case 'click':
		case 'auxclick':
		case 'dblclick':
		case 'mousedown':
		case 'mouseup':
		case 'pointerdown':
		case 'pointerup':
		case 'keydown':
		case 'keyup':
		case 'keypress':
		case 'beforeinput':
		case 'input':
		case 'change':
		case 'compositionstart':
		case 'compositionupdate':
		case 'compositionend':
		case 'submit':
		case 'focusin':
		case 'focusout':
			return true;
		default:
			return false;
	}
}

function isHostInteractEvent(type: string): boolean {
	return (
		type === 'pointerdown' ||
		type === 'mousedown' ||
		type === 'click' ||
		type === 'focusin'
	);
}

function isAudioGestureEvent(type: string): boolean {
	return (
		type === 'pointerdown' ||
		type === 'mousedown' ||
		type === 'pointerup' ||
		type === 'click' ||
		type === 'keydown' ||
		type === 'keyup' ||
		type === 'keypress' ||
		type === 'touchstart'
	);
}

interface HostAudioContextEntry {
	ctx: AudioContext;
	explicitlySuspended: boolean;
	buffers: Map<number, AudioBuffer>;
	gains: Map<number, GainNode>;
	panners: Map<number, StereoPannerNode | PannerNode>;
	sources: Map<number, AudioScheduledSourceNode>;
	nodes: Map<number, AudioNode>;
}

const DEFAULT_FORWARDED_EVENTS = [
	'click',
	'auxclick',
	'dblclick',
	'mousedown',
	'mouseup',
	'mousemove',
	'mouseover',
	'mouseout',
	'mouseenter',
	'mouseleave',
	'wheel',
	'contextmenu',
	'pointerdown',
	'pointerup',
	'pointermove',
	'pointerover',
	'pointerout',
	'pointerenter',
	'pointerleave',
	'pointercancel',
	'pointerrawupdate',
	'touchstart',
	'touchmove',
	'touchend',
	'touchcancel',
	'keydown',
	'keyup',
	'keypress',
	'beforeinput',
	'input',
	'change',
	'compositionstart',
	'compositionupdate',
	'compositionend',
	'selectionchange',
	'submit',
	'focusin',
	'focusout',
	'focus',
	'blur',
	'scroll',
	'transitionrun',
	'transitionstart',
	'transitionend',
	'transitioncancel',
	'animationstart',
	'animationiteration',
	'animationend',
	'animationcancel',
	'beforetoggle',
	'toggle',
];

const NODE_ID_ATTR = 'data-stomp-nid';
const COSMETIC_SHEET_ID = -100;
function isMediaLayoutAttr(attrLower: string): boolean {
	return (
		attrLower === 'class' ||
		attrLower === 'style' ||
		attrLower === 'hidden' ||
		attrLower === 'theater' ||
		attrLower === 'fullscreen' ||
		attrLower === 'width' ||
		attrLower === 'height'
	);
}

const SAFE_TAGS = new Set([
	'div',
	'span',
	'p',
	'a',
	'li',
	'ul',
	'ol',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'button',
	'img',
	'input',
	'section',
	'article',
	'header',
	'footer',
	'nav',
	'main',
	'td',
	'tr',
	'table',
	'tbody',
	'thead',
	'label',
	'form',
	'strong',
	'em',
	'small',
	'br',
	'hr',
	'video',
	'audio',
	'source',
	'track',
	'canvas',
	'picture',
	'select',
	'option',
	'optgroup',
	'textarea',
	'fieldset',
	'legend',
	'details',
	'summary',
	'dialog',
	'progress',
	'meter',
	'figure',
	'figcaption',
	'svg',
	'path',
	'circle',
	'rect',
	'ellipse',
	'line',
	'polyline',
	'polygon',
	'g',
	'defs',
	'symbol',
	'use',
	'filter',
	'pattern',
	'marker',
	'switch',
	'lineargradient',
	'radialgradient',
	'stop',
	'text',
	'tspan',
	'textpath',
	'clippath',
	'mask',
	'image',
	'foreignobject',
	'fegaussianblur',
	'fecolormatrix',
	'fecomposite',
	'fedropshadow',
	'feflood',
	'feimage',
	'femerge',
	'femergenode',
	'feoffset',
	'fecomponenttransfer',
	'fefunca',
	'fefuncr',
	'fefuncg',
	'fefuncb',
	'feblend',
	'feconvolvematrix',
	'fediffuselighting',
	'fedisplacementmap',
	'fedistantlight',
	'femorphology',
	'fepointlight',
	'fespecularlighting',
	'fespotlight',
	'fetile',
	'feturbulence',
	'animatemotion',
	'animatetransform',
	'desc',
	'metadata',
	'view',
]);

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';

const BG_IMAGE_RE = /url\(|gradient\(/i;
const STOMP_BASE_HEADER_RE = /^\s*\/\*@vdom-base:([^*]*(?:\*(?!\/)[^*]*)*)\*\//;
const STOMP_SR_HEADER_RE = /^\s*\/\*@vdom-sr:(\d+)\*\//;

function isFragmentSkipTag(tag: string): boolean {
	return (
		tag === 'script' ||
		tag === 'style' ||
		tag === 'video' ||
		tag === 'audio' ||
		tag === 'iframe' ||
		tag === 'select' ||
		tag === 'svg'
	);
}

function isMediaSrcTag(tag: string): boolean {
	return (
		tag === 'img' ||
		tag === 'video' ||
		tag === 'audio' ||
		tag === 'source' ||
		tag === 'track' ||
		tag === 'embed' ||
		tag === 'input' ||
		tag === 'iframe' ||
		tag === 'frame'
	);
}

function isAttachShadowAllowedTag(tag: string): boolean {
	switch (tag) {
		case 'article':
		case 'aside':
		case 'blockquote':
		case 'body':
		case 'div':
		case 'footer':
		case 'h1':
		case 'h2':
		case 'h3':
		case 'h4':
		case 'h5':
		case 'h6':
		case 'header':
		case 'main':
		case 'nav':
		case 'p':
		case 'section':
		case 'span':
			return true;
		default:
			return tag.includes('-');
	}
}

function parseSheetBaseHeader(cssText: string): {
	baseUrl?: string;
	shadowRootId?: number;
	css: string;
} {
	let css = cssText;
	let baseUrl: string | undefined;
	let shadowRootId: number | undefined;
	for (let pass = 0; pass < 2; pass++) {
		let p = 0;
		const len = css.length;
		while (p < len) {
			const c = css.charCodeAt(p);
			if (c === 32 || (c >= 9 && c <= 13)) {
				p++;
			} else {
				break;
			}
		}
		if (p >= len) break;
		const ch = css.charCodeAt(p);
		if (ch < 128 && (ch !== 47 || css.charCodeAt(p + 1) !== 42)) break;
		const srMatch = STOMP_SR_HEADER_RE.exec(css);
		if (srMatch) {
			const parsed = Number.parseInt(srMatch[1], 10);
			if (Number.isFinite(parsed) && parsed > 0) {
				shadowRootId = parsed;
			}
			css = css.slice(srMatch[0].length);
			continue;
		}
		const baseMatch = STOMP_BASE_HEADER_RE.exec(css);
		if (baseMatch) {
			const rawBase = baseMatch[1].trim();
			baseUrl = rawBase || undefined;
			css = css.slice(baseMatch[0].length);
			continue;
		}
		break;
	}
	return { baseUrl, shadowRootId, css };
}

/**
 * Sets an element's CSS class without invoking SVGElement's read-only
 * `SVGAnimatedString` `className` setter.
 */
function setElementClassName(
	el: HostDOMElementLike,
	value: string,
	isSvg = false,
): void {
	const ns = (el as { namespaceURI?: unknown }).namespaceURI;
	if (
		isSvg ||
		ns === SVG_NAMESPACE ||
		(typeof SVGElement !== 'undefined' && el instanceof SVGElement) ||
		typeof el.className !== 'string'
	) {
		el.setAttribute('class', value);
		return;
	}
	el.className = value;
}

const SVG_TAGS = new Set([
	'svg',
	'path',
	'circle',
	'rect',
	'ellipse',
	'line',
	'polyline',
	'polygon',
	'g',
	'defs',
	'symbol',
	'use',
	'filter',
	'pattern',
	'marker',
	'switch',
	'lineargradient',
	'radialgradient',
	'stop',
	'text',
	'tspan',
	'textpath',
	'clippath',
	'mask',
	'image',
	'foreignobject',
	'fegaussianblur',
	'fecolormatrix',
	'fecomposite',
	'fedropshadow',
	'feflood',
	'feimage',
	'femerge',
	'femergenode',
	'feoffset',
	'fecomponenttransfer',
	'fefunca',
	'fefuncr',
	'fefuncg',
	'fefuncb',
	'feblend',
	'feconvolvematrix',
	'fediffuselighting',
	'fedisplacementmap',
	'fedistantlight',
	'femorphology',
	'fepointlight',
	'fespecularlighting',
	'fespotlight',
	'fetile',
	'feturbulence',
	'animatemotion',
	'animatetransform',
	'desc',
	'metadata',
	'view',
]);

const SVG_CANONICAL_TAGS = new Map<string, string>([
	['clippath', 'clipPath'],
	['lineargradient', 'linearGradient'],
	['radialgradient', 'radialGradient'],
	['foreignobject', 'foreignObject'],
	['fegaussianblur', 'feGaussianBlur'],
	['fecolormatrix', 'feColorMatrix'],
	['fecomposite', 'feComposite'],
	['fedropshadow', 'feDropShadow'],
	['feflood', 'feFlood'],
	['feimage', 'feImage'],
	['femerge', 'feMerge'],
	['femergenode', 'feMergeNode'],
	['feoffset', 'feOffset'],
	['fecomponenttransfer', 'feComponentTransfer'],
	['fefunca', 'feFuncA'],
	['fefuncr', 'feFuncR'],
	['fefuncg', 'feFuncG'],
	['fefuncb', 'feFuncB'],
	['feblend', 'feBlend'],
	['feconvolvematrix', 'feConvolveMatrix'],
	['fediffuselighting', 'feDiffuseLighting'],
	['fedisplacementmap', 'feDisplacementMap'],
	['fedistantlight', 'feDistantLight'],
	['femorphology', 'feMorphology'],
	['fepointlight', 'fePointLight'],
	['fespecularlighting', 'feSpecularLighting'],
	['fespotlight', 'feSpotLight'],
	['fetile', 'feTile'],
	['feturbulence', 'feTurbulence'],
	['textpath', 'textPath'],
	['animatemotion', 'animateMotion'],
	['animatetransform', 'animateTransform'],
]);

const SVG_CANONICAL_ATTRS = new Map<string, string>([
	['viewbox', 'viewBox'],
	['preserveaspectratio', 'preserveAspectRatio'],
	['gradientunits', 'gradientUnits'],
	['gradienttransform', 'gradientTransform'],
	['clippathunits', 'clipPathUnits'],
	['patternunits', 'patternUnits'],
	['patterntransform', 'patternTransform'],
	['patterncontentunits', 'patternContentUnits'],
	['spreadmethod', 'spreadMethod'],
	['stddeviation', 'stdDeviation'],
	['filterunits', 'filterUnits'],
	['primitiveunits', 'primitiveUnits'],
	['maskunits', 'maskUnits'],
	['maskcontentunits', 'maskContentUnits'],
	['textlength', 'textLength'],
	['startoffset', 'startOffset'],
	['pathlength', 'pathLength'],
	['markerwidth', 'markerWidth'],
	['markerheight', 'markerHeight'],
	['markerunits', 'markerUnits'],
	['refx', 'refX'],
	['refy', 'refY'],
	['basefrequency', 'baseFrequency'],
	['numoctaves', 'numOctaves'],
	['tablevalues', 'tableValues'],
]);

function isInertTag(tag: string): boolean {
	switch (tag.length) {
		case 3:
			return tag === 'set';
		case 4:
			return tag === 'link' || tag === 'base' || tag === 'meta';
		case 5:
			return tag === 'embed' || tag === 'style' || tag === 'frame';
		case 6:
			return (
				tag === 'script' ||
				tag === 'iframe' ||
				tag === 'object' ||
				tag === 'applet' ||
				tag === 'portal'
			);
		case 7:
			return tag === 'animate';
		case 8:
			return tag === 'noscript' || tag === 'frameset';
		default:
			return false;
	}
}

const HOST_XML_ATTR_NAME_RE =
	// eslint-disable-next-line no-misleading-character-class
	/^[A-Za-z_:\u00C0-\u02FF\u0370-\u1FFF\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD][A-Za-z0-9_.:\-\u00B7\u00C0-\u02FF\u0300-\u1FFF\u203F-\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]*$/;

function isValidHostAttrName(name: string): boolean {
	const len = name.length;
	if (len === 0) return false;
	const c0 = name.charCodeAt(0);
	if (!(
		(c0 >= 97 && c0 <= 122) ||
		(c0 >= 65 && c0 <= 90) ||
		c0 === 95 ||
		c0 === 58
	)) {
		return c0 >= 0x80 && HOST_XML_ATTR_NAME_RE.test(name);
	}
	for (let i = 1; i < len; i++) {
		const c = name.charCodeAt(i);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 45 ||
			c === 95 ||
			c === 58 ||
			c === 46
		) {
			continue;
		}
		if (c >= 0x80) return HOST_XML_ATTR_NAME_RE.test(name);
		return false;
	}
	return true;
}

const SAFE_ATTRS = new Set([
	'class',
	'id',
	'role',
	'title',
	'type',
	'name',
	'placeholder',
	'value',
	'tabindex',
	'alt',
	'colspan',
	'rowspan',
	'width',
	'height',
	'frameborder',
	'scrolling',
	'disabled',
	'checked',
	'readonly',
	'hidden',
	'for',
	'autocomplete',
	'controls',
	'autoplay',
	'muted',
	'loop',
	'playsinline',
	'preload',
	'crossorigin',
	'viewbox',
	'd',
	'fill',
	'stroke',
	'stroke-width',
	'stroke-linecap',
	'stroke-linejoin',
	'transform',
	'cx',
	'cy',
	'r',
	'rx',
	'ry',
	'x',
	'y',
	'x1',
	'y1',
	'x2',
	'y2',
	'points',
	'preserveaspectratio',
	'offset',
	'stop-color',
	'stop-opacity',
	'aria-label',
	'aria-hidden',
	'aria-expanded',
	'aria-controls',
	'aria-selected',
	'aria-current',
	'multiple',
	'selected',
	'rows',
	'cols',
	'min',
	'max',
	'step',
	'maxlength',
	'pattern',
	'required',
	'autofocus',
	'loading',
	'decoding',
	'sizes',
	'slot',
	'part',
	'exportparts',
	'is',
	'open',
	'dir',
	'lang',
	'data-vdom-defined',
]);

function isSingleUrlAttr(attr: string): boolean {
	switch (attr) {
		case 'href':
		case 'xlink:href':
		case 'src':
		case 'action':
		case 'formaction':
		case 'poster':
		case 'data':
		case 'background':
		case 'cite':
		case 'manifest':
			return true;
		default:
			return false;
	}
}

const SAFE_DATA_IMAGE_RE =
	/^data:image\/(?:(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:;[^,]*)?;base64,|svg\+xml(?:;[a-z0-9.+_-]+(?:=[^;,]+)?)*(?:;base64)?,)/i;
const SVG_DATA_UNSAFE_RE =
	/<\s*\/?\s*script\b|(?:^|[\s"'<>/])on[a-z]+\s*=|(?:javascript|vbscript)\s*:/i;
const FAILED_BLOB_URL_TTL_MS = 5000;
const VALID_DATA_FONT_RE =
	/^data:(?:font\/[a-z0-9.+-]+|application\/(?:font-[a-z0-9.+-]+|x-font-[a-z0-9.+-]+|vnd\.ms-fontobject|octet-stream))(?:;[^,]*)?,(.+)$/i;
const FONT_ASSET_URL_RE =
	/(?:\.(?:woff2?|ttf|otf)(?:[?#]|$)|^https?:\/\/fonts\.gstatic\.com\/)/i;
const LEGACY_FONT_URL_RE = /\.(?:eot|svg)(?:[?#]|$)/i;
const LEGACY_FONT_FORMAT_RE =
	/\bformat\(\s*(?:['"]?(?:embedded-opentype|svg)['"]?)\s*\)/i;
const IMPORTANT_SUFFIX_RE = /\s*!\s*important\s*$/i;

function isValidFontFaceUrl(rawUrl: string): boolean {
	const compact = stripAsciiControlAndSpace(rawUrl);
	if (!compact) return false;
	const c0 = compact.charCodeAt(0);
	if (
		c0 === 47 ||
		(c0 === 104 &&
			(compact.startsWith('https:') || compact.startsWith('http:')))
	) {
		return true;
	}
	if (c0 === 100 && compact.startsWith('data:')) {
		return compact !== 'data:,' && VALID_DATA_FONT_RE.test(compact);
	}
	if (c0 === 98 && compact.startsWith('blob:')) {
		return (
			compact.startsWith('https://', 5) ||
			compact.startsWith('http://', 5) ||
			compact.startsWith('null/', 5)
		);
	}
	const lower = compact.toLowerCase();
	const lc0 = lower.charCodeAt(0);
	if (lc0 === 100 && lower.startsWith('data:')) {
		return lower !== 'data:,' && VALID_DATA_FONT_RE.test(compact);
	}
	if (lc0 === 98 && lower.startsWith('blob:')) {
		return (
			lower.startsWith('https://', 5) ||
			lower.startsWith('http://', 5) ||
			lower.startsWith('null/', 5)
		);
	}
	if (
		(lc0 === 106 && lower.startsWith('javascript:')) ||
		(lc0 === 118 && lower.startsWith('vbscript:')) ||
		(lc0 === 97 && lower.startsWith('about:'))
	) {
		return false;
	}
	return true;
}

function isFontFaceCandidateValid(candidate: string): boolean {
	if (LEGACY_FONT_FORMAT_RE.test(candidate)) return false;
	const len = candidate.length;
	let i = 0;
	let quote = 0;
	while (i < len) {
		const c = candidate.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (
			(c | 32) === 117 &&
			i + 3 < len &&
			(candidate.charCodeAt(i + 1) | 32) === 114 &&
			(candidate.charCodeAt(i + 2) | 32) === 108 &&
			candidate.charCodeAt(i + 3) === 40
		) {
			const prev = i > 0 ? candidate.charCodeAt(i - 1) : 0;
			const prevIsIdent =
				(prev >= 65 && prev <= 90) ||
				(prev >= 97 && prev <= 122) ||
				(prev >= 48 && prev <= 57) ||
				prev === 95 ||
				prev === 45;
			if (!prevIsIdent) {
				let j = i + 4;
				while (j < len && candidate.charCodeAt(j) <= 0x20) j++;
				let urlValue: string;
				const q = j < len ? candidate.charCodeAt(j) : 0;
				if (q === 34 || q === 39) {
					const start = j + 1;
					j++;
					while (j < len) {
						const qc = candidate.charCodeAt(j);
						if (qc === 92 && j + 1 < len) {
							j += 2;
							continue;
						}
						if (qc === q) break;
						j++;
					}
					urlValue = candidate.slice(start, j);
					while (j < len && candidate.charCodeAt(j) !== 41) j++;
				} else {
					const start = j;
					let depth = 0;
					while (j < len) {
						const uc = candidate.charCodeAt(j);
						if (uc === 40) depth++;
						else if (uc === 41) {
							if (depth === 0) break;
							depth--;
						}
						j++;
					}
					urlValue = candidate.slice(start, j).trim();
				}
				if (!isValidFontFaceUrl(urlValue)) return false;
				i = j + 1;
				continue;
			}
		}
		i++;
	}
	return true;
}

function sanitizeFontFaceSrcValue(rawValue: string): string | null {
	const kept: string[] = [];
	const len = rawValue.length;
	let start = 0;
	let quote = 0;
	let parenDepth = 0;
	for (let i = 0; i <= len; i++) {
		const c = i < len ? rawValue.charCodeAt(i) : 44;
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i++;
				continue;
			}
			if (c === quote) quote = 0;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			continue;
		}
		if (c === 40) {
			parenDepth++;
			continue;
		}
		if (c === 41 && parenDepth > 0) {
			parenDepth--;
			continue;
		}
		if (c === 44 && parenDepth === 0) {
			const candidate = rawValue.slice(start, i).trim();
			if (candidate && isFontFaceCandidateValid(candidate)) {
				kept.push(candidate);
			}
			start = i + 1;
		}
	}
	const n = kept.length;
	if (n === 0) return null;
	if (n === 1) return kept[0];
	let out = kept[0];
	for (let i = 1; i < n; i++) out += `, ${kept[i]}`;
	return out;
}

const UNRESOLVED_FONT_HTTP_URL_RE = /url\(\s*['"]?\s*https?:\/\//i;

export function filterHoistableFontFaces(
	fontFacesCss: string,
	skipUnresolvedHttp = false,
): string {
	if (!fontFacesCss) return '';
	let keptRules = '';
	const len = fontFacesCss.length;
	let pos = 0;
	while (pos < len) {
		const atIdx = fontFacesCss.indexOf('@font-face', pos);
		if (atIdx < 0) break;
		const openBrace = fontFacesCss.indexOf('{', atIdx + 10);
		if (openBrace < 0) break;
		let depth = 1;
		let quote = 0;
		let i = openBrace + 1;
		while (i < len && depth > 0) {
			const c = fontFacesCss.charCodeAt(i);
			if (quote !== 0) {
				if (c === 92 && i + 1 < len) {
					i += 2;
					continue;
				}
				if (c === quote) quote = 0;
			} else if (c === 34 || c === 39) {
				quote = c;
			} else if (c === 123) {
				depth++;
			} else if (c === 125) {
				depth--;
			}
			i++;
		}
		const body = fontFacesCss.slice(openBrace + 1, depth === 0 ? i - 1 : i);
		pos = i;
		const decls = parseDeclarations(body);
		let keptDecls = '';
		let hasValidSrc = false;
		for (let di = 0; di < decls.length; di++) {
			const d = decls[di];
			if (d.property === 'src') {
				const sanitized = sanitizeFontFaceSrcValue(d.value);
				if (
					sanitized !== null &&
					(!skipUnresolvedHttp || !UNRESOLVED_FONT_HTTP_URL_RE.test(sanitized))
				) {
					hasValidSrc = true;
					const part = d.important
						? `src: ${sanitized} !important;`
						: `src: ${sanitized};`;
					keptDecls = keptDecls ? `${keptDecls} ${part}` : part;
				}
			} else {
				const part = d.important
					? `${d.property}: ${d.value} !important;`
					: `${d.property}: ${d.value};`;
				keptDecls = keptDecls ? `${keptDecls} ${part}` : part;
			}
		}
		if (hasValidSrc) {
			const rule = `@font-face { ${keptDecls} }`;
			keptRules = keptRules ? `${keptRules}\n${rule}` : rule;
		}
	}
	return keptRules;
}

interface ParsedHoistedFontFace {
	key: string;
	descKey: string;
	family: string;
	src: string;
	descriptors: FontFaceDescriptors;
}

function unquoteCssFontName(raw: string): string {
	const trimmed = raw.trim();
	const len = trimmed.length;
	if (len >= 2) {
		const first = trimmed.charCodeAt(0);
		if (
			(first === 34 || first === 39) &&
			trimmed.charCodeAt(len - 1) === first
		) {
			const inner = trimmed.slice(1, -1);
			let bs = inner.indexOf('\\');
			if (bs === -1) return inner;
			const iLen = inner.length;
			let out = '';
			let last = 0;
			while (bs !== -1 && bs + 1 < iLen) {
				const next = inner.charCodeAt(bs + 1);
				if (next === 34 || next === 39 || next === 92) {
					out += inner.slice(last, bs);
					last = bs + 1;
					bs = inner.indexOf('\\', bs + 2);
				} else {
					bs = inner.indexOf('\\', bs + 1);
				}
			}
			return last === 0 ? inner : out + inner.slice(last);
		}
	}
	return trimmed;
}

function parseHoistedFontFaceRules(
	fontFacesCss: string,
): ParsedHoistedFontFace[] {
	if (!fontFacesCss) return [];
	const out: ParsedHoistedFontFace[] = [];
	const len = fontFacesCss.length;
	let pos = 0;
	while (pos < len) {
		const atIdx = fontFacesCss.indexOf('@font-face', pos);
		if (atIdx < 0) break;
		const openBrace = fontFacesCss.indexOf('{', atIdx + 10);
		if (openBrace < 0) break;
		let depth = 1;
		let quote = 0;
		let i = openBrace + 1;
		while (i < len && depth > 0) {
			const c = fontFacesCss.charCodeAt(i);
			if (quote !== 0) {
				if (c === 92 && i + 1 < len) {
					i += 2;
					continue;
				}
				if (c === quote) quote = 0;
			} else if (c === 34 || c === 39) {
				quote = c;
			} else if (c === 123) {
				depth++;
			} else if (c === 125) {
				depth--;
			}
			i++;
		}
		const body = fontFacesCss.slice(openBrace + 1, depth === 0 ? i - 1 : i);
		pos = i;
		const decls = parseDeclarations(body);
		let family = '';
		let src = '';
		const descriptors: FontFaceDescriptors = {};
		for (let di = 0; di < decls.length; di++) {
			const d = decls[di];
			switch (d.property) {
				case 'font-family':
					family = unquoteCssFontName(d.value);
					break;
				case 'src':
					src = d.value.trim();
					break;
				case 'font-style':
					descriptors.style = d.value.trim();
					break;
				case 'font-weight':
					descriptors.weight = d.value.trim();
					break;
				case 'font-stretch':
					descriptors.stretch = d.value.trim();
					break;
				case 'unicode-range':
					descriptors.unicodeRange = d.value.trim();
					break;
				case 'font-feature-settings':
					descriptors.featureSettings = d.value.trim();
					break;
				case 'font-display':
					descriptors.display = d.value.trim() as FontDisplay;
					break;
			}
		}
		if (family && src) {
			const descKey = `${family}\0${descriptors.style ?? ''}\0${descriptors.weight ?? ''}\0${descriptors.stretch ?? ''}\0${descriptors.unicodeRange ?? ''}`;
			const key = `${descKey}\0${src}`;
			out.push({ key, descKey, family, src, descriptors });
		}
	}
	return out;
}

function isBlobDataOrHash(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	const c0 = s.charCodeAt(0);
	if (c0 === 35) return true;
	if (len < 5 || s.charCodeAt(4) !== 58) return false;
	if (c0 === 98)
		return (
			s.charCodeAt(1) === 108 &&
			s.charCodeAt(2) === 111 &&
			s.charCodeAt(3) === 98
		);
	if (c0 === 100)
		return (
			s.charCodeAt(1) === 97 &&
			s.charCodeAt(2) === 116 &&
			s.charCodeAt(3) === 97
		);
	return false;
}

function stripAsciiControlAndSpace(input: string): string {
	const len = input.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		if (input.charCodeAt(i) <= 0x20) {
			if (i > last) out += input.slice(last, i);
			last = i + 1;
		}
	}
	if (last === 0) return input;
	return last < len ? out + input.slice(last) : out;
}

// eslint-disable-next-line no-control-regex
const SVG_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;
// eslint-disable-next-line no-control-regex
const SVG_CTRL_GLOBAL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]+/g;

function isLazyLoadingAttr(raw: string | null | undefined): boolean {
	if (raw === null || raw === undefined || raw.length !== 4) return false;
	if (raw === 'lazy') return true;
	const c0 = raw.charCodeAt(0);
	const c1 = raw.charCodeAt(1);
	const c2 = raw.charCodeAt(2);
	const c3 = raw.charCodeAt(3);
	return (
		(c0 === 108 || c0 === 76) &&
		(c1 === 97 || c1 === 65) &&
		(c2 === 122 || c2 === 90) &&
		(c3 === 121 || c3 === 89)
	);
}

function isSafeDataImageUrl(compact: string, rawTrimmed: string): boolean {
	if (
		compact.length < 11 ||
		(compact.charCodeAt(0) | 32) !== 100 ||
		(compact.charCodeAt(1) | 32) !== 97 ||
		(compact.charCodeAt(2) | 32) !== 116 ||
		(compact.charCodeAt(3) | 32) !== 97 ||
		compact.charCodeAt(4) !== 58
	) {
		return false;
	}
	if (!SAFE_DATA_IMAGE_RE.test(compact)) return false;
	if (
		compact.length < 18 ||
		(compact.charCodeAt(11) | 32) !== 115 ||
		(compact.charCodeAt(12) | 32) !== 118 ||
		(compact.charCodeAt(13) | 32) !== 103 ||
		compact.charCodeAt(14) !== 43 ||
		(compact.charCodeAt(15) | 32) !== 120 ||
		(compact.charCodeAt(16) | 32) !== 109 ||
		(compact.charCodeAt(17) | 32) !== 108 ||
		(compact.charCodeAt(5) | 32) !== 105 ||
		(compact.charCodeAt(6) | 32) !== 109 ||
		(compact.charCodeAt(7) | 32) !== 97 ||
		(compact.charCodeAt(8) | 32) !== 103 ||
		(compact.charCodeAt(9) | 32) !== 101 ||
		compact.charCodeAt(10) !== 47
	) {
		return true;
	}
	const commaIdx = rawTrimmed.indexOf(',');
	if (commaIdx < 0) return false;
	const payload = rawTrimmed.slice(commaIdx + 1);
	let hasBase64 = false;
	let semi = rawTrimmed.indexOf(';');
	while (semi !== -1 && semi + 7 <= commaIdx) {
		if (
			(rawTrimmed.charCodeAt(semi + 1) | 32) === 98 &&
			(rawTrimmed.charCodeAt(semi + 2) | 32) === 97 &&
			(rawTrimmed.charCodeAt(semi + 3) | 32) === 115 &&
			(rawTrimmed.charCodeAt(semi + 4) | 32) === 101 &&
			rawTrimmed.charCodeAt(semi + 5) === 54 &&
			rawTrimmed.charCodeAt(semi + 6) === 52
		) {
			hasBase64 = true;
			break;
		}
		semi = rawTrimmed.indexOf(';', semi + 1);
	}
	let decoded: string;
	if (hasBase64) {
		const b64 = stripAsciiControlAndSpace(payload);
		try {
			const globalBuf = (
				globalThis as unknown as {
					Buffer?: {
						from: (
							s: string,
							enc: string,
						) => { toString: (enc: string) => string };
					};
				}
			).Buffer;
			if (typeof atob === 'function') {
				decoded = atob(b64);
			} else if (globalBuf) {
				decoded = globalBuf.from(b64, 'base64').toString('utf8');
			} else {
				return false;
			}
		} catch {
			return false;
		}
	} else if (payload.includes('%')) {
		try {
			decoded = decodeURIComponent(payload);
		} catch {
			decoded = payload;
		}
	} else {
		decoded = payload;
	}
	// Strip ASCII control characters (except tab/newline/CR) before pattern checks.
	const sanitizedCheck = SVG_CTRL_RE.test(decoded)
		? decoded.replace(SVG_CTRL_GLOBAL_RE, '')
		: decoded;
	return !SVG_DATA_UNSAFE_RE.test(sanitizedCheck);
}

function isSafeUrlAttrValue(raw: string): boolean {
	const trimmed = raw.trim();
	const compact = stripAsciiControlAndSpace(trimmed);
	if (!compact || compact.charCodeAt(0) === 35) return true;
	if (compact.startsWith('https:') || compact.startsWith('http:')) {
		return true;
	}
	// Relative URL: no colon before the first '/', '?', or '#'.
	let sawColon = false;
	for (let i = 0; i < compact.length; i++) {
		const ch = compact.charCodeAt(i);
		if (ch === 58) {
			sawColon = true;
			break;
		}
		if (ch === 47 || ch === 63 || ch === 35) return true;
	}
	if (!sawColon) return true;
	const c0 = compact.charCodeAt(0);
	if (
		(c0 === 109 && compact.startsWith('mailto:')) ||
		(c0 === 116 && compact.startsWith('tel:'))
	) {
		return true;
	}
	if (c0 === 98 && compact.startsWith('blob:')) {
		if (
			compact.startsWith('https://', 5) ||
			compact.startsWith('http://', 5) ||
			compact.startsWith('null/', 5)
		) {
			return true;
		}
	}
	if (c0 === 100 && compact.startsWith('data:')) {
		return isSafeDataImageUrl(compact, trimmed);
	}
	const lower = compact.toLowerCase();
	const lc0 = lower.charCodeAt(0);
	if (
		(lc0 === 104 &&
			(lower.startsWith('https:') || lower.startsWith('http:'))) ||
		(lc0 === 109 && lower.startsWith('mailto:')) ||
		(lc0 === 116 && lower.startsWith('tel:'))
	) {
		return true;
	}
	if (lc0 === 98 && lower.startsWith('blob:')) {
		return (
			lower.startsWith('https://', 5) ||
			lower.startsWith('http://', 5) ||
			lower.startsWith('null/', 5)
		);
	}
	if (lc0 === 100 && lower.startsWith('data:')) {
		return isSafeDataImageUrl(compact, trimmed);
	}
	return false;
}

interface ParsedSrcsetCandidate {
	rawToken: string;
	desc: string;
}

/**
 * Parses an HTML `srcset` / `imagesrcset` attribute per the HTML Living Standard
 * candidate-string grammar, preserving commas inside `data:` URLs and CDN transform
 * paths (e.g. `https://cdn.example/w_400,f_auto/a.jpg 400w`).
 */
function parseSrcsetCandidates(raw: string): ParsedSrcsetCandidate[] {
	const out: ParsedSrcsetCandidate[] = [];
	const len = raw.length;
	let i = 0;

	while (i < len) {
		// Skip leading ASCII whitespace and commas.
		while (i < len && (raw.charCodeAt(i) === 44 || raw.charCodeAt(i) <= 0x20)) {
			i++;
		}
		if (i >= len) break;

		// Read URL token (non-whitespace sequence).
		const urlStart = i;
		while (i < len && raw.charCodeAt(i) > 0x20) {
			i++;
		}
		let urlEnd = i;

		// If the URL token ends with one or more commas, those commas terminate
		// the candidate with no descriptor (HTML spec step 6).
		let endedByComma = false;
		while (urlEnd > urlStart && raw.charCodeAt(urlEnd - 1) === 44) {
			urlEnd--;
			endedByComma = true;
		}
		const rawToken = raw.slice(urlStart, urlEnd);
		if (!rawToken) continue;

		if (endedByComma) {
			out.push({ rawToken, desc: '' });
			continue;
		}

		// Read optional descriptor until the next top-level comma (outside parens).
		const descStart = i;
		let parenDepth = 0;
		while (i < len) {
			const c = raw.charCodeAt(i);
			if (c === 40) {
				parenDepth++;
			} else if (c === 41 && parenDepth > 0) {
				parenDepth--;
			} else if (c === 44 && parenDepth === 0) {
				break;
			}
			i++;
		}
		const rawDesc = raw.slice(descStart, i).trim();
		const desc = rawDesc ? ` ${rawDesc}` : '';
		out.push({ rawToken, desc });
		if (i < len && raw.charCodeAt(i) === 44) {
			i++;
		}
	}

	return out;
}

function isSafeSrcsetAttrValue(raw: string): boolean {
	const candidates = parseSrcsetCandidates(raw);
	for (let i = 0; i < candidates.length; i++) {
		if (!isSafeUrlAttrValue(candidates[i].rawToken)) return false;
	}
	return true;
}

export function bridgeDocumentToRing(
	doc: VirtualDocument,
	ring: MutationRing,
): () => void {
	const sink = (ev: DocumentMutationEvent): void => {
		switch (ev.kind) {
			case 'createElement':
				ring.push({
					op: MUTATION_OP.CREATE_EL,
					nodeId: ev.nodeId,
					tagName: ev.tagName,
				});
				break;
			case 'createText':
				ring.push({
					op: MUTATION_OP.CREATE_TEXT,
					nodeId: ev.nodeId,
					text: ev.data,
				});
				break;
			case 'setAttribute':
				ring.push({
					op: MUTATION_OP.SET_ATTR,
					nodeId: ev.nodeId,
					name: ev.name,
					value: ev.value,
				});
				break;
			case 'removeAttribute':
				ring.push({
					op: MUTATION_OP.REMOVE_ATTR,
					nodeId: ev.nodeId,
					name: ev.name,
				});
				break;
			case 'append':
				ring.push({
					op: MUTATION_OP.APPEND,
					parentId: ev.parentId,
					childId: ev.childId,
				});
				break;
			case 'insertBefore':
				ring.push({
					op: MUTATION_OP.INSERT_BEFORE,
					parentId: ev.parentId,
					childId: ev.childId,
					refId: ev.refId,
				});
				break;
			case 'remove':
				ring.push({
					op: MUTATION_OP.REMOVE,
					parentId: ev.parentId,
					childId: ev.childId,
				});
				break;
			case 'setText':
				ring.push({
					op: MUTATION_OP.SET_TEXT,
					nodeId: ev.nodeId,
					text: ev.data,
				});
				break;
			case 'setStyle':
				ring.push({
					op: MUTATION_OP.SET_STYLE,
					nodeId: ev.nodeId,
					name: ev.name,
					value: ev.value,
				});
				break;
			case 'customElementDefined':
				ring.push({
					op: MUTATION_OP.SET_ATTR,
					nodeId: ev.nodeId,
					name: 'data-vdom-defined',
					value: '',
				});
				break;
		}
	};
	doc.setMutationSink(sink);
	return () => doc.setMutationSink(null);
}

const MAX_NODE_ARRAY_LENGTH = 16384;
function isSvgCssVarAttr(attr: string): boolean {
	switch (attr) {
		case 'fill':
		case 'stroke':
		case 'stop-color':
		case 'flood-color':
		case 'lighting-color':
		case 'color':
		case 'stroke-width':
		case 'stroke-dasharray':
		case 'stroke-dashoffset':
		case 'stroke-opacity':
		case 'fill-opacity':
		case 'stop-opacity':
		case 'flood-opacity':
		case 'opacity':
		case 'font-size':
		case 'font-family':
		case 'transform-origin':
			return true;
		default:
			return false;
	}
}
const MAX_RESOLVED_BLOB_URLS = 512;
const MAX_EAGER_LAYOUT_READS_WITH_SAB = 64;
const MAX_EAGER_LAYOUT_READS_NO_SAB = 512;
const MAX_SHEETS_DIRTY_REQUEUE_NO_SAB = 1024;
const MAX_OBSERVED_LAYOUT_READS_PER_FRAME = 64;
const NON_LAYOUT_TAGS = new Set([
	'base',
	'clippath',
	'defs',
	'desc',
	'fecolormatrix',
	'fegaussianblur',
	'femerge',
	'femergenode',
	'filter',
	'head',
	'lineargradient',
	'link',
	'mask',
	'meta',
	'metadata',
	'noscript',
	'optgroup',
	'option',
	'param',
	'pattern',
	'radialgradient',
	'script',
	'source',
	'stop',
	'style',
	'template',
	'title',
	'track',
]);
const RESIZE_RESCOPE_DEBOUNCE_MS = 60;
const IMAGE_FETCH_RETRY_DELAY_MS = 150;

export function resolveMaxHighPriorityImageFetches(): number {
	const cores =
		typeof navigator !== 'undefined' &&
		typeof navigator.hardwareConcurrency === 'number' &&
		navigator.hardwareConcurrency > 0
			? Math.floor(navigator.hardwareConcurrency)
			: 4;
	return Math.max(16, Math.min(48, cores * 3));
}
const NON_COMPOSED_INNER_SHADOW_EVENTS: readonly string[] = [
	'change',
	'submit',
	'scroll',
	'select',
	'toggle',
	'reset',
	'invalid',
];

function splitUrlFragment(rawUrl: string): { baseUrl: string; hash: string } {
	const hashIdx = rawUrl.indexOf('#');
	if (hashIdx < 0) return { baseUrl: rawUrl, hash: '' };
	return { baseUrl: rawUrl.slice(0, hashIdx), hash: rawUrl.slice(hashIdx) };
}

const stylePropRegexCache = new Map<string, RegExp>();
const IMPORTANT_END_RE = /\s*!important\s*$/;

function isAsciiSpace(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

function resolveDualColorScheme(
	raw: string,
	hostScheme: 'light' | 'dark',
): string {
	let start = 0;
	let end = raw.length;
	while (start < end && isAsciiSpace(raw.charCodeAt(start))) start++;
	while (end > start && isAsciiSpace(raw.charCodeAt(end - 1))) end--;
	if (start === end) return raw;
	let hasOnly = false;
	let hasLight = false;
	let hasDark = false;
	let sawSpace = false;
	let i = start;
	while (i < end) {
		const code = raw.charCodeAt(i);
		if (code > 127) {
			const trimmed = raw.trim();
			if (!trimmed || !/\s/.test(trimmed)) return raw;
			const tokens = trimmed.toLowerCase().split(/\s+/);
			hasOnly = false;
			hasLight = false;
			hasDark = false;
			for (let k = 0; k < tokens.length; k++) {
				const t = tokens[k];
				if (t === 'only') hasOnly = true;
				else if (t === 'light') hasLight = true;
				else if (t === 'dark') hasDark = true;
				else return raw;
			}
			return hasLight && hasDark
				? hasOnly
					? `only ${hostScheme}`
					: hostScheme
				: raw;
		}
		if (isAsciiSpace(code)) {
			sawSpace = true;
			i++;
			continue;
		}
		const tStart = i;
		while (i < end) {
			const c = raw.charCodeAt(i);
			if (c > 127) break;
			if (isAsciiSpace(c)) break;
			i++;
		}
		const len = i - tStart;
		if (len === 4) {
			const c0 = raw.charCodeAt(tStart) | 32;
			const c1 = raw.charCodeAt(tStart + 1) | 32;
			const c2 = raw.charCodeAt(tStart + 2) | 32;
			const c3 = raw.charCodeAt(tStart + 3) | 32;
			if (c0 === 111 && c1 === 110 && c2 === 108 && c3 === 121) {
				hasOnly = true;
			} else if (c0 === 100 && c1 === 97 && c2 === 114 && c3 === 107) {
				hasDark = true;
			} else {
				return raw;
			}
		} else if (len === 5) {
			if (
				(raw.charCodeAt(tStart) | 32) === 108 &&
				(raw.charCodeAt(tStart + 1) | 32) === 105 &&
				(raw.charCodeAt(tStart + 2) | 32) === 103 &&
				(raw.charCodeAt(tStart + 3) | 32) === 104 &&
				(raw.charCodeAt(tStart + 4) | 32) === 116
			) {
				hasLight = true;
			} else {
				return raw;
			}
		} else {
			return raw;
		}
	}
	if (!sawSpace || !hasLight || !hasDark) return raw;
	return hasOnly ? `only ${hostScheme}` : hostScheme;
}

interface ResolvedSrcsetCandidate {
	rawToken: string;
	absUrl: string;
	desc: string;
}

function selectBestSrcsetCandidate(
	candidates: ResolvedSrcsetCandidate[],
	dpr: number,
	targetWidth: number,
): ResolvedSrcsetCandidate | null {
	if (candidates.length === 0) return null;
	if (candidates.length === 1) return candidates[0];
	const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
	const safeWidth =
		Number.isFinite(targetWidth) && targetWidth > 0 ? targetWidth : 1280;
	const widthCandidates: Array<{
		item: ResolvedSrcsetCandidate;
		w: number;
	}> = [];
	const densityCandidates: Array<{
		item: ResolvedSrcsetCandidate;
		x: number;
	}> = [];
	for (let i = 0; i < candidates.length; i++) {
		const item = candidates[i];
		const rawDesc = item.desc;
		let end = rawDesc.length;
		while (end > 0) {
			const c = rawDesc.charCodeAt(end - 1);
			if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) end--;
			else break;
		}
		if (end > 1) {
			const unit = rawDesc.charCodeAt(end - 1) | 32;
			if (unit === 119) {
				const w = Number.parseFloat(rawDesc);
				if (Number.isFinite(w) && w > 0) {
					widthCandidates.push({ item, w });
					continue;
				}
			} else if (unit === 120) {
				const x = Number.parseFloat(rawDesc);
				if (Number.isFinite(x) && x > 0) {
					densityCandidates.push({ item, x });
					continue;
				}
			}
		}
		densityCandidates.push({ item, x: 1 });
	}
	if (widthCandidates.length > 0) {
		const desiredPx = Math.max(1, safeWidth * safeDpr);
		let bestIdx = -1;
		let bestW = Infinity;
		let maxIdx = 0;
		let maxW = widthCandidates[0].w;
		for (let i = 0; i < widthCandidates.length; i++) {
			const w = widthCandidates[i].w;
			if (w >= desiredPx && w < bestW) {
				bestW = w;
				bestIdx = i;
			}
			if (w > maxW || (w === maxW && i > maxIdx)) {
				maxW = w;
				maxIdx = i;
			}
		}
		return widthCandidates[bestIdx !== -1 ? bestIdx : maxIdx].item;
	}
	let bestIdx = -1;
	let bestX = Infinity;
	let maxIdx = 0;
	let maxX = densityCandidates[0].x;
	for (let i = 0; i < densityCandidates.length; i++) {
		const x = densityCandidates[i].x;
		if (x >= safeDpr && x < bestX) {
			bestX = x;
			bestIdx = i;
		}
		if (x > maxX || (x === maxX && i > maxIdx)) {
			maxX = x;
			maxIdx = i;
		}
	}
	return densityCandidates[bestIdx !== -1 ? bestIdx : maxIdx].item;
}

function sanitizeColorSchemeValue(
	raw: string | null | undefined,
): string | null {
	if (typeof raw !== 'string') return null;
	if (
		raw === 'light' ||
		raw === 'dark' ||
		raw === 'normal' ||
		raw === 'light dark' ||
		raw === 'dark light'
	) {
		return raw;
	}
	let start = 0;
	let end = raw.length;
	while (start < end && isAsciiSpace(raw.charCodeAt(start))) start++;
	while (end > start && isAsciiSpace(raw.charCodeAt(end - 1))) end--;
	if (start === end) return null;
	let out = '';
	let i = start;
	while (i < end) {
		const code = raw.charCodeAt(i);
		if (code > 127) {
			const trimmed = raw.trim().toLowerCase();
			if (!trimmed) return null;
			const parts = trimmed.split(/\s+/);
			out = '';
			for (let k = 0; k < parts.length; k++) {
				const t = parts[k];
				if (t === 'light' || t === 'dark' || t === 'only' || t === 'normal') {
					out = out ? `${out} ${t}` : t;
				}
			}
			return out || null;
		}
		if (isAsciiSpace(code)) {
			i++;
			continue;
		}
		const tStart = i;
		while (i < end) {
			const c = raw.charCodeAt(i);
			if (c > 127) break;
			if (isAsciiSpace(c)) break;
			i++;
		}
		if (i < end && raw.charCodeAt(i) > 127) {
			const trimmed = raw.trim().toLowerCase();
			if (!trimmed) return null;
			const parts = trimmed.split(/\s+/);
			out = '';
			for (let k = 0; k < parts.length; k++) {
				const t = parts[k];
				if (t === 'light' || t === 'dark' || t === 'only' || t === 'normal') {
					out = out ? `${out} ${t}` : t;
				}
			}
			return out || null;
		}
		const len = i - tStart;
		if (len === 4) {
			const c0 = raw.charCodeAt(tStart) | 32;
			const c1 = raw.charCodeAt(tStart + 1) | 32;
			const c2 = raw.charCodeAt(tStart + 2) | 32;
			const c3 = raw.charCodeAt(tStart + 3) | 32;
			if (c0 === 100 && c1 === 97 && c2 === 114 && c3 === 107) {
				out = out ? `${out} dark` : 'dark';
			} else if (c0 === 111 && c1 === 110 && c2 === 108 && c3 === 121) {
				out = out ? `${out} only` : 'only';
			}
		} else if (len === 5) {
			if (
				(raw.charCodeAt(tStart) | 32) === 108 &&
				(raw.charCodeAt(tStart + 1) | 32) === 105 &&
				(raw.charCodeAt(tStart + 2) | 32) === 103 &&
				(raw.charCodeAt(tStart + 3) | 32) === 104 &&
				(raw.charCodeAt(tStart + 4) | 32) === 116
			) {
				out = out ? `${out} light` : 'light';
			}
		} else if (len === 6) {
			if (
				(raw.charCodeAt(tStart) | 32) === 110 &&
				(raw.charCodeAt(tStart + 1) | 32) === 111 &&
				(raw.charCodeAt(tStart + 2) | 32) === 114 &&
				(raw.charCodeAt(tStart + 3) | 32) === 109 &&
				(raw.charCodeAt(tStart + 4) | 32) === 97 &&
				(raw.charCodeAt(tStart + 5) | 32) === 108
			) {
				out = out ? `${out} normal` : 'normal';
			}
		}
	}
	return out || null;
}

function isCssNoneValue(raw: string): boolean {
	if (raw === 'none') return true;
	let s = 0;
	let e = raw.length;
	while (s < e && raw.charCodeAt(s) <= 32) s++;
	while (e > s && raw.charCodeAt(e - 1) <= 32) e--;
	return (
		e - s === 4 &&
		(raw.charCodeAt(s) | 32) === 110 &&
		(raw.charCodeAt(s + 1) | 32) === 111 &&
		(raw.charCodeAt(s + 2) | 32) === 110 &&
		(raw.charCodeAt(s + 3) | 32) === 101
	);
}

function isTransparentCssBg(color: string, image: string): boolean {
	if (image.length > 0 && !isCssNoneValue(image)) {
		let s = 0;
		let e = image.length;
		while (s < e && image.charCodeAt(s) <= 32) s++;
		while (e > s && image.charCodeAt(e - 1) <= 32) e--;
		if (e > s) return false;
	}
	if (!color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)') {
		return true;
	}
	if (color.charCodeAt(0) === 35) {
		const len = color.length;
		if (len === 4 || len === 7) return false;
		if (len === 5 || len === 9) {
			return (
				(len === 5 && color.charCodeAt(4) === 48) ||
				(len === 9 && color.charCodeAt(7) === 48 && color.charCodeAt(8) === 48)
			);
		}
	}
	if (
		color.charCodeAt(0) === 114 &&
		color.startsWith('rgb(') &&
		color.indexOf('/') === -1
	) {
		return false;
	}
	const c = color.trim().toLowerCase();
	if (!c || c === 'transparent' || c === 'rgba(0, 0, 0, 0)') return true;
	const slashIdx = c.indexOf('/');
	if (slashIdx !== -1) {
		let end = c.length;
		while (end > slashIdx + 1 && c.charCodeAt(end - 1) <= 0x20) end--;
		if (end > slashIdx + 1 && c.charCodeAt(end - 1) === 41) {
			end--;
			while (end > slashIdx + 1 && c.charCodeAt(end - 1) <= 0x20) end--;
		}
		let start = slashIdx + 1;
		while (start < end && c.charCodeAt(start) <= 0x20) start++;
		const alphaRaw = c.slice(start, end);
		const alpha = alphaRaw.endsWith('%')
			? Number.parseFloat(alphaRaw) / 100
			: Number.parseFloat(alphaRaw);
		if (Number.isFinite(alpha) && alpha === 0) return true;
	}
	if (c.startsWith('rgba(') || c.startsWith('hsla(')) {
		const c1 = c.indexOf(',', 5);
		if (c1 !== -1) {
			const c2 = c.indexOf(',', c1 + 1);
			if (c2 !== -1) {
				const c3 = c.indexOf(',', c2 + 1);
				if (c3 !== -1 && c.indexOf(',', c3 + 1) === -1) {
					const alpha = Number.parseFloat(c.slice(c3 + 1, c.length - 1));
					if (Number.isFinite(alpha) && alpha === 0) return true;
				}
			}
		}
	}
	return false;
}

export class ViewportHost {
	readonly instanceId: string;
	baseUrl?: string;

	private readonly hostEl: HostElementLike;
	private readonly shadowRoot: HostShadowRootLike;
	private readonly hostDoc: HostDocumentLike;
	private readonly rootEl: HostDOMElementLike;
	private readonly nodes = new Map<number, HostDOMNodeLike>();
	private readonly nodeArray: Array<HostDOMNodeLike | undefined> = [];
	private readonly nodeIds = new WeakMap<HostDOMNodeLike, number>();
	private readonly textNodeIds = new WeakMap<HostDOMNodeLike, number>();
	private readonly pendingAppends = new Map<number, number[]>();
	private readonly pendingChildParent = new Map<number, number>();
	private readonly appendListPool: number[][] = [];
	private readonly sheets = new Map<number, string>();
	private readonly rawSheets = new Map<number, string>();
	private readonly sheetBaseUrls = new Map<number, string>();
	private readonly sheetFontFaces = new Map<number, string>();
	private readonly sheetProperties = new Map<number, string>();
	private hostFontStyleEl: HostDOMElementLike | null = null;
	private readonly hostFontFaces = new Map<
		string,
		{ ff: FontFace; descKey: string }
	>();
	private readonly supersededFontFaces = new Set<FontFace>();
	private hostPropertyStyleEl: HostDOMElementLike | null = null;
	private readonly constructedSheets = new Map<number, CSSStyleSheet>();
	private readonly dirtySheetIds = new Set<number>();
	private readonly fallbackStyleNodes = new Map<number, HostDOMElementLike>();
	private readonly resolvedBlobUrls = new Map<string, string>();
	private readonly borrowedBlobUrls = new Set<string>();
	private readonly ownsAssetBlobUrls: boolean;
	private blobCacheGen = 0;
	private syncLayoutActive = false;
	private readonly pinnedResolvedBlobUrls = new Set<string>();
	private readonly inflightBlobFetches = new Map<
		string,
		Promise<string | null>
	>();
	private readonly failedBlobUrls = new Map<string, number>();
	private readonly attrResolveGen = new Map<string, number>();
	private readonly nodeAttrKeys = new Map<number, Set<string>>();
	private readonly dirtyLayoutNodeIds = new Set<number>();
	private readonly observedLayoutNodeIds = new Set<number>();
	private observedLayoutIdsArray: number[] | null = null;
	private priorityLayoutNodeIds = new Set<number>();
	private priorityLayoutNodeIdsSpare = new Set<number>();
	private readonly removedLayoutNodeIds = new Set<number>();
	private readonly lastLayoutMetrics = new Map<number, LayoutSyncEntry>();
	private readonly failedImageRetryCounts = new Map<string, number>();
	private readonly imageRetryTimers = new Set<ReturnType<typeof setTimeout>>();
	private readonly imageLoadCleanups = new Map<number, () => void>();
	private readonly innerShadowCleanups = new Map<number, Array<() => void>>();
	private readonly handledInnerShadowEvents = new WeakMap<
		object,
		Set<string>
	>();
	private pendingShadowSheetRescopes = new Map<number, Set<number>>();
	private lastAdoptedSheets: CSSStyleSheet[] | null = null;
	private lastHostFontCss = '';
	private lastHostPropertyCss = '';
	private readonly pendingRemovedNodes = new Map<number, HostDOMNodeLike>();
	private readonly pendingMoveEvents = new Map<
		string,
		ForwardedViewportEvent
	>();
	private readonly boundListeners: Array<{
		type: string;
		fn: (ev: any) => void;
		capture: boolean;
		target?: 'shadow' | 'doc';
	}> = [];
	private pending: MutationCommand[] = [];
	private pendingNeedsCoalesce = false;
	private readonly scheduleFrame: (cb: () => void) => number;
	private readonly cancelFrame: (id: number) => void;
	private readonly resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	private readonly loadAssetBlobUrl?: (
		absUrl: string,
		highPriority?: boolean,
	) => Promise<string | null>;
	private readonly virtualDocument?: VirtualDocument;
	private readonly geometryCache?: LayoutGeometryCache;
	private readonly onLayoutSync?: (entries: LayoutSyncEntry[]) => void;
	private readonly onViewportResize?: (
		width: number,
		height: number,
		dpr?: number,
	) => void;
	private readonly onCosmeticClassIds?: (
		classes: string[],
		ids: string[],
	) => void;
	private readonly cosmeticSeenClasses = new Set<string>();
	private readonly cosmeticSeenIds = new Set<string>();
	private readonly cosmeticPendingClasses = new Set<string>();
	private readonly cosmeticPendingIds = new Set<string>();
	private cosmeticClassIdTimer: ReturnType<typeof setTimeout> | null = null;
	private cosmeticProceduralFilters: CompiledFilter[] = [];
	private cosmeticProceduralPath = '';
	private cosmeticProceduralApplied = new WeakSet<Element>();
	private cosmeticProceduralTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly onEvent?: (event: ForwardedViewportEvent) => void;
	private readonly onMediaEvent?: (event: Record<string, unknown>) => void;
	private readonly onImageLoadState?: (state: ImageLoadStateEvent) => void;
	private readonly onCanvasTransfer?: (
		nodeId: number,
		canvas: OffscreenCanvas,
	) => void;
	private readonly onHostInteract?: (event: HostInteractEvent) => void;
	private readonly writeNodeIdAttr: boolean;
	private readonly nodeIdAttr: string;
	private readonly nodeIdAttrLower: string;
	private readonly rootClass: string;
	private readonly htmlClass: string;
	private readonly bodyClass: string;
	private readonly namespaceCustomProps: boolean;
	private readonly scopeViewportUnits: boolean;
	private readonly cssPrefix: string;
	private readonly rootRoles = new Map<number, string>();
	private readonly defaultRootOverflow: string;
	private rootOverflowDirty = false;
	private rootBackgroundDirty = false;
	private overflowPropagatedNodeId: number | null = null;
	private bgPropagatedNodeId: number | null = null;
	private lastRootBgColor = '';
	private lastRootBgImage = '';
	private lastRootBgPosition = '';
	private lastRootBgSize = '';
	private lastRootBgRepeat = '';
	private lastRootBgAttachment = '';
	private rootOverflowX = 'auto';
	private rootOverflowY = 'auto';
	private readonly nodeTagNames = new Map<number, string>();
	private readonly inertNodeIds = new Set<number>();
	private readonly svgNodeIds = new Set<number>();
	private readonly svgHrefMirrorNodeIds = new Set<number>();
	private readonly mediaNodeIds = new Set<number>();
	private readonly canvasNodeIds = new Set<number>();
	private readonly transferredCanvases = new Set<number>();
	private cachedMoveOrigin: { x: number; y: number } | null = null;
	private readonly boundMediaNodes = new Map<number, () => void>();
	private readonly mediaSources = new Map<number, MediaSource>();
	private readonly mediaSourceCleanups = new Map<number, Array<() => void>>();
	private readonly mediaSourceBlobUrls = new Map<number, string>();
	private readonly pendingMsOpenOps = new Map<number, Array<() => void>>();
	private readonly pendingSbIds = new Set<number>();
	private readonly pendingSbCommands = new Map<
		number,
		Array<Record<string, unknown>>
	>();
	private readonly revokedBlobUrls = new Set<string>();
	private static readonly MAX_DETACHED_MEDIA_NODES = 16;
	private readonly nodeAttachedMs = new Map<number, number>();
	private readonly detachedMediaNodes = new Map<
		number,
		{ el: HostDOMElementLike; msId: number; at: number }
	>();
	private readonly pendingMediaCommands = new Map<
		number,
		Array<Record<string, unknown>>
	>();
	private readonly pendingMsAttachCommands = new Map<
		number,
		Array<Record<string, unknown>>
	>();
	private readonly pendingPlayMediaNodeIds = new Set<number>();
	private readonly autoplayMutedMediaNodeIds = new Set<number>();
	private readonly deferredUnmuteMediaNodeIds = new Set<number>();
	private readonly audioContexts = new Map<number, HostAudioContextEntry>();
	private hasUserGesture = false;
	private readonly sourceBuffers = new Map<
		number,
		{
			sb: SourceBuffer;
			queue: Array<() => void>;
			queueHead: number;
			msId: number;
			sbId: number;
			cleanup: Array<() => void>;
		}
	>();
	private readonly childViewports = new Map<number, ViewportHost>();
	private readonly childContainers = new Map<number, HostDOMElementLike>();
	private readonly hostOverlays = new Map<string, HostOverlayHandle>();
	private readonly collapsedNodeIds = new Set<number>();
	private hostOverlayLayer: HostDOMElementLike | null = null;
	private paintCanvas: HostDOMElementLike | null = null;
	private paintCtx: CanvasRenderingContext2D | null = null;
	private paintDecoder: VideoDecoder | null = null;
	private paintDecoderCodec = '';
	private paintDecoderWidth = 0;
	private paintDecoderHeight = 0;
	private paintNeedKey = true;
	private readonly sharedKeyframes = new Map<string, string>();
	private readonly sharedFonts = new Map<string, string>();
	private readonly scopeCssOptions: {
		instanceId: string;
		baseUrl?: string;
		resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
		htmlClass: string;
		bodyClass: string;
		sharedKeyframes: Map<string, string>;
		sharedFonts: Map<string, string>;
		namespaceCustomProps: boolean;
		scopeViewportUnits: boolean;
		hoistFontFaces: boolean;
		hoistProperties: boolean;
		mediaEnv?: MediaQueryEnv;
	};
	private readonly onScheduledFrame = (): void => {
		this.pendingFrameId = null;
		if (this.layoutSyncThrottleFrameId !== null) {
			this.cancelFrame(this.layoutSyncThrottleFrameId);
			this.layoutSyncThrottleFrameId = null;
		}
		this.layoutSyncRanThisFrame = false;
		this.flush();
	};
	private readonly onScheduledMoveFrame = (): void => {
		this.pendingMoveFrameId = null;
		this.flushPendingMoveEvents();
	};
	private readonly onScheduledRescopeFrame = (): void => {
		this.pendingRescopeFrameId = null;
		if (
			this.disposed ||
			(this.pendingSheetRescopes.size === 0 &&
				this.pendingShadowSheetRescopes.size === 0)
		) {
			this.pendingSheetRescopes.clear();
			this.pendingShadowSheetRescopes.clear();
			return;
		}
		this.drainPendingSheetRescopes();
		this.scheduleFlush();
	};

	private readonly onLayoutSyncThrottleFrame = (): void => {
		this.layoutSyncThrottleFrameId = null;
		this.layoutSyncRanThisFrame = false;
		const shouldRun =
			this.layoutSyncDeferred ||
			this.dirtyLayoutNodeIds.size > 0 ||
			this.removedLayoutNodeIds.size > 0 ||
			this.priorityLayoutNodeIds.size > 0;
		this.layoutSyncDeferred = false;
		if (
			shouldRun &&
			!this.disposed &&
			!this.renderBlocked &&
			(this.geometryCache || this.onLayoutSync)
		) {
			this.syncDirtyLayouts();
		}
	};

	private drainPendingSheetRescopes(): void {
		if (this.pendingRescopeFrameId !== null) {
			this.cancelFrame(this.pendingRescopeFrameId);
			this.pendingRescopeFrameId = null;
		}
		if (
			this.disposed ||
			(this.pendingSheetRescopes.size === 0 &&
				this.pendingShadowSheetRescopes.size === 0)
		) {
			this.pendingSheetRescopes.clear();
			this.pendingShadowSheetRescopes.clear();
			return;
		}
		// While renderBlocked is true the page has not revealed yet, so drain
		// all queued initial stylesheets in one pass instead of splitting them
		// across frames and risking a half-styled reveal (CLS).
		const deadline =
			!this.renderBlocked &&
			typeof performance !== 'undefined' &&
			typeof performance.now === 'function'
				? performance.now() + 8
				: 0;
		if (this.pendingSheetRescopes.size > 0) {
			const sheetBatch = this.pendingSheetRescopes;
			this.pendingSheetRescopes = new Set();
			let hitBudget = false;
			for (const sid of sheetBatch) {
				if (hitBudget) {
					this.pendingSheetRescopes.add(sid);
					continue;
				}
				if (this.rawSheets.has(sid)) {
					this.rescopeSheet(sid, 0, true);
				}
				if (deadline > 0 && performance.now() >= deadline) {
					hitBudget = true;
				}
			}
		}
		if (
			this.pendingShadowSheetRescopes.size > 0 &&
			(deadline === 0 || performance.now() < deadline)
		) {
			const srBatch = this.pendingShadowSheetRescopes;
			this.pendingShadowSheetRescopes = new Map();
			let hitBudget = false;
			for (const [srNodeId, srSheets] of srBatch) {
				if (hitBudget) {
					let target = this.pendingShadowSheetRescopes.get(srNodeId);
					if (!target) {
						target = new Set();
						this.pendingShadowSheetRescopes.set(srNodeId, target);
					}
					for (const sid of srSheets) target.add(sid);
					continue;
				}
				if (!this.nativeShadowRoots.has(srNodeId)) continue;
				const srMap = this.shadowRootSheets.get(srNodeId);
				if (!srMap) continue;
				for (const sid of srSheets) {
					if (hitBudget) {
						let rem = this.pendingShadowSheetRescopes.get(srNodeId);
						if (!rem) {
							rem = new Set();
							this.pendingShadowSheetRescopes.set(srNodeId, rem);
						}
						rem.add(sid);
						continue;
					}
					const latestCss = srMap.get(sid);
					if (latestCss !== undefined) {
						this.applyShadowRootSheet(srNodeId, sid, latestCss, 0, true);
					}
					if (deadline > 0 && performance.now() >= deadline) {
						hitBudget = true;
					}
				}
			}
		}
		this.syncHostFontStyles();
		this.syncHostPropertyStyles();
		if (
			!this.disposed &&
			this.pendingRescopeFrameId === null &&
			(this.pendingSheetRescopes.size > 0 ||
				this.pendingShadowSheetRescopes.size > 0)
		) {
			this.pendingRescopeFrameId = this.scheduleFrame(
				this.onScheduledRescopeFrame,
			);
		}
	}

	private readonly shadowRootNodeIds = new Set<number>();
	private readonly nativeShadowRoots = new Map<number, HostShadowRootLike>();
	private readonly hostNodeShadowRootId = new Map<number, number>();
	private readonly shadowRootSheets = new Map<number, Map<number, string>>();
	private readonly shadowRootStyleEls = new Map<
		number,
		Map<number, HostDOMElementLike>
	>();
	private readonly sheetShadowRootIds = new Map<number, number>();
	private pendingFrameId: number | null = null;
	private pendingMoveFrameId: number | null = null;
	private pendingRescopeFrameId: number | null = null;
	private pendingSheetRescopes = new Set<number>();
	private layoutSyncRanThisFrame = false;
	private layoutSyncDeferred = false;
	private layoutSyncThrottleFrameId: number | null = null;
	private observedLayoutCursor = 0;
	private hostFontStylesDirty = false;
	private hostPropertyStylesDirty = false;
	private viewportActive = false;
	private lastInteractedNodeId: number | null = null;
	private lastFocusedNodeId: number | null = null;
	private readonly recentUserValues = new Map<
		number,
		{ history: Set<string>; lastInputTime: number }
	>();
	private readonly forwardedKeyEvents = new WeakSet<object>();
	private readonly forwardedPointerEvents = new WeakSet<object>();
	private readonly recentOverOutInTurn = new Set<string>();
	private clearOverOutScheduled = false;
	private readonly transparentCanvas: boolean;
	private sheetsDirty = false;
	private renderBlocked = false;
	private pendingFocusNodeId: number | null = null;
	private renderGateTimer: ReturnType<typeof setTimeout> | null = null;
	private lastRequestedPointerLockNodeId: number | null = null;
	private pendingPointerLockRequest: {
		nodeId: number;
		options?: unknown;
	} | null = null;
	private activeMouseDrag = false;
	private activeMouseButtonDown = false;
	private activeDragNodeId: number | null = null;
	private readonly activeCapturedPointers = new Map<number, number>();
	private activeTouchDragNodeId: number | null = null;
	private observedNativePointerRawUpdate = false;
	private resizeObserver: ResizeObserver | null = null;
	private windowResizeCleanup: (() => void) | null = null;
	private rescopeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
	private suppressFocusEchoDepth = 0;
	private lastReportedViewportW = 0;
	private lastReportedViewportH = 0;
	private lastReportedViewportDpr = 0;
	private mediaEnv: MediaQueryEnv | null = null;
	private readonly mediaDependentSheetIds = new Set<number>();
	private readonly mediaDependentShadowSheets = new Set<number>();
	private readonly shadowSheetScopeCache = new Map<
		string,
		ReturnType<typeof scopeCSS>
	>();
	private readonly sourceMediaAttrs = new Map<number, string>();
	private readonly skippedSourceSrcsets = new Map<
		number,
		{ attrName: string; rawValue: string }
	>();
	private inFlushBatch = false;
	private pendingSourceSrcsets = new Map<
		number,
		{
			node: HostDOMElementLike;
			attrLower: string;
			outName: string;
			rawValue: string;
		}
	>();
	private pendingSourceSrcsetsSpare = new Map<
		number,
		{
			node: HostDOMElementLike;
			attrLower: string;
			outName: string;
			rawValue: string;
		}
	>();
	private lazyImgObserver: IntersectionObserver | null = null;
	private readonly pendingLazyImages = new Map<
		object,
		Map<string, () => void>
	>();
	private lastInteractionAtMs = 0;
	private hostColorScheme: 'light' | 'dark';
	private hasExplicitColorScheme: boolean;
	private pageColorScheme: string | null = null;
	private hostReducedMotion: 'no-preference' | 'reduce';
	private hostForcedColors: 'none' | 'active';
	private hostPrefersContrast?: 'no-preference' | 'more' | 'less' | 'custom';
	private hostPrefersReducedTransparency?: 'no-preference' | 'reduce';
	private hostInvertedColors?: 'none' | 'inverted';
	private hostColorGamut?: 'srgb' | 'p3' | 'rec2020';
	private hostHover?: 'hover' | 'none';
	private hostAnyHover?: 'hover' | 'none';
	private hostPointer?: 'fine' | 'coarse' | 'none';
	private hostAnyPointer?: 'fine' | 'coarse' | 'none';
	private hostDprOverride?: number;
	private disposed = false;

	constructor(hostElement: HostElementLike, options: ViewportHostOptions) {
		this.hostEl = hostElement;
		this.instanceId = options.instanceId;
		this.baseUrl = options.baseUrl;
		this.resolveUrl = options.resolveUrl;
		this.loadAssetBlobUrl = options.loadAssetBlobUrl;
		this.ownsAssetBlobUrls = options.ownsAssetBlobUrls !== false;
		this.syncLayoutActive = options.syncLayoutActive === true;
		this.virtualDocument = options.virtualDocument;
		this.geometryCache = options.geometryCache;
		this.onLayoutSync = options.onLayoutSync;
		this.onViewportResize = options.onViewportResize;
		this.onCosmeticClassIds = options.onCosmeticClassIds;
		this.onEvent = options.onEvent;
		this.onMediaEvent = options.onMediaEvent;
		this.onImageLoadState = options.onImageLoadState;
		this.onCanvasTransfer = options.onCanvasTransfer;
		this.onHostInteract = options.onHostInteract;
		this.writeNodeIdAttr =
			options.nodeIdAttr !== undefined && options.nodeIdAttr.length > 0;
		this.nodeIdAttr = this.writeNodeIdAttr ? options.nodeIdAttr! : NODE_ID_ATTR;
		this.nodeIdAttrLower = this.nodeIdAttr.toLowerCase();
		this.rootClass = options.rootClass ?? 'stomp-root';
		this.htmlClass = options.htmlClass ?? 'vdom-html';
		this.bodyClass = options.bodyClass ?? 'vdom-body';
		this.namespaceCustomProps = options.namespaceCustomProps !== false;
		this.scopeViewportUnits = options.scopeViewportUnits !== false;
		this.transparentCanvas = options.transparentCanvas === true;
		this.hasExplicitColorScheme = options.colorScheme !== undefined;
		this.hostColorScheme = options.colorScheme ?? 'light';
		this.hostReducedMotion = options.reducedMotion ?? 'no-preference';
		this.hostForcedColors = options.forcedColors ?? 'none';
		this.hostPrefersContrast = options.prefersContrast;
		this.hostPrefersReducedTransparency = options.prefersReducedTransparency;
		this.hostInvertedColors = options.invertedColors;
		this.hostColorGamut = options.colorGamut;
		this.hostHover = options.hover;
		this.hostAnyHover = options.anyHover;
		this.hostPointer = options.pointer;
		this.hostAnyPointer = options.anyPointer;
		this.cssPrefix = makeSafeCssPrefix(this.instanceId);
		this.scopeCssOptions = {
			instanceId: this.instanceId,
			baseUrl: this.baseUrl,
			resolveUrl: this.resolveUrl,
			htmlClass: this.htmlClass,
			bodyClass: this.bodyClass,
			sharedKeyframes: this.sharedKeyframes,
			sharedFonts: this.sharedFonts,
			namespaceCustomProps: this.namespaceCustomProps,
			scopeViewportUnits: this.scopeViewportUnits,
			hoistFontFaces: true,
			hoistProperties: true,
		};

		const doc =
			options.hostDocument ??
			hostElement.ownerDocument ??
			(typeof document !== 'undefined'
				? (document as unknown as HostDocumentLike)
				: null);
		if (!doc) {
			throw new Error('ViewportHost requires a hostDocument');
		}
		this.hostDoc = doc;

		this.scheduleFrame =
			options.scheduleFrame ??
			(typeof requestAnimationFrame === 'function'
				? (cb) => requestAnimationFrame(cb)
				: (cb) => {
						let cancelled = false;
						const id = Math.floor(Math.random() * 0x7fffffff) + 1;
						queueMicrotask(() => {
							this.microtaskCancels.delete(id);
							if (!cancelled) cb();
						});
						this.microtaskCancels.set(id, () => {
							cancelled = true;
						});
						return id;
					});

		this.cancelFrame =
			options.cancelFrame ??
			(typeof cancelAnimationFrame === 'function'
				? (id) => cancelAnimationFrame(id)
				: (id) => {
						const cancel = this.microtaskCancels.get(id);
						if (cancel) {
							cancel();
							this.microtaskCancels.delete(id);
						}
					});

		// Always attach a closed shadow root to guarantee DOM and CSS encapsulation.
		this.shadowRoot = hostElement.attachShadow({ mode: 'closed' });

		// Mount a non-scrolling container-query wrapper inside :host so
		// container-type: size (needed for cqw/cqh/cqmin/cqmax viewport units)
		// anchors position: fixed descendants to the viewport frame instead of
		// trapping them inside the scrolling rootEl.
		const containerEl = this.hostDoc.createElement('div');
		setElementClassName(containerEl, `${this.rootClass}-container`);
		containerEl.style.setProperty('display', 'block');
		containerEl.style.setProperty('position', 'relative');
		containerEl.style.setProperty('width', '100%');
		containerEl.style.setProperty('height', '100%');
		containerEl.style.setProperty('margin', '0');
		containerEl.style.setProperty('padding', '0');
		containerEl.style.setProperty('border', '0');
		containerEl.style.setProperty('box-sizing', 'border-box');
		containerEl.style.setProperty('overflow', 'clip');
		containerEl.style.setProperty('container-type', 'size');
		this.shadowRoot.appendChild(containerEl);

		// Mount isolated inner container with root CSS reset, explicit 100%
		// viewport sizing, and scrolling.
		this.rootEl = this.hostDoc.createElement('div');
		setElementClassName(this.rootEl, this.rootClass);
		this.rootEl.style.setProperty('display', 'block');
		this.rootEl.style.setProperty('position', 'relative');
		this.rootEl.style.setProperty('width', '100%');
		this.rootEl.style.setProperty('height', '100%');
		this.rootEl.style.setProperty('margin', '0');
		this.rootEl.style.setProperty('padding', '0');
		this.rootEl.style.setProperty('border', '0');
		this.rootEl.style.setProperty('box-sizing', 'border-box');
		this.defaultRootOverflow = options.rootOverflow ?? 'auto';
		this.rootOverflowX = this.defaultRootOverflow;
		this.rootOverflowY = this.defaultRootOverflow;
		this.rootEl.style.setProperty('overflow', this.defaultRootOverflow);
		this.rootEl.style.setProperty('isolation', 'isolate');
		this.rootEl.style.setProperty('outline', 'none');
		this.rootEl.setAttribute('tabindex', '-1');
		containerEl.appendChild(this.rootEl);

		// Map virtual document root (nodeId 0) to rootEl.
		this.setNode(0, this.rootEl, false);

		// Apply host reset stylesheet via adoptedStyleSheets when supported.
		// Manage color-scheme via @layer stomp-reset :host without touching
		// inline hostEl.style so host CSS rules (e.g. :root[data-pm-page-scheme])
		// continue to toggle live.
		this.sheets.set(0, this.buildResetSheetCss());
		this.dirtySheetIds.add(0);
		this.syncStyleSheets();

		// Forward user events from the closed shadow root back to the virtual document.
		// Composed UI events listen in bubble phase so targets and nested child
		// ShadowRoots handle them first, then stopPropagation() blocks leakage to host.
		const eventTypes = options.forwardedEvents ?? DEFAULT_FORWARDED_EVENTS;
		const attached = new Set<string>();
		for (const type of eventTypes) {
			const capture = !isStopPropagationEvent(type);
			const fn = (ev: any): void => this.handleShadowEvent(type, ev);
			const listenerOpts = isPassiveEvent(type)
				? { capture, passive: true }
				: capture;
			this.shadowRoot.addEventListener(type, fn, listenerOpts);
			this.boundListeners.push({ type, fn, capture });
			attached.add(type);
		}
		for (const type of STOP_PROPAGATION_EVENTS) {
			if (attached.has(type)) continue;
			const fn = (ev: any): void => {
				if (this.disposed) return;
				if (typeof ev?.stopPropagation === 'function') {
					ev.stopPropagation();
				}
				if (isHostInteractEvent(type)) {
					this.notifyHostInteract(type);
				}
				if (isAudioGestureEvent(type)) {
					this.notifyAudioUserGesture();
				}
			};
			const listenerOpts = isPassiveEvent(type)
				? { capture: false, passive: true }
				: false;
			this.shadowRoot.addEventListener(type, fn, listenerOpts);
			this.boundListeners.push({ type, fn, capture: false });
		}

		// Prevent native HTML5 ghost-image drag on non-explicitly draggable nodes
		// (e.g. puzzle captcha <img> pieces and slider handles) so move events continue.
		const handleDragStart = (ev: any): void => {
			if (this.disposed) return;
			if (!this.isExplicitlyDraggableTarget(ev?.target)) {
				if (typeof ev?.preventDefault === 'function') {
					ev.preventDefault();
				}
			}
		};
		this.shadowRoot.addEventListener('dragstart', handleDragStart, true);
		this.boundListeners.push({
			type: 'dragstart',
			fn: handleDragStart,
			capture: true,
		});

		if (typeof this.hostDoc.addEventListener === 'function') {
			const handlePointerLockChange = (ev: any): void => {
				if (this.disposed) return;
				const shadowDocOrRoot = this.shadowRoot as unknown as {
					pointerLockElement?: HostDOMNodeLike | null;
				};
				const hostDocRef = this.hostDoc as unknown as {
					pointerLockElement?: HostDOMNodeLike | null;
				};
				const lockEl =
					shadowDocOrRoot.pointerLockElement ??
					hostDocRef.pointerLockElement ??
					null;
				let lockedId = lockEl ? (this.nodeIds.get(lockEl) ?? null) : null;
				if (
					lockedId === null &&
					lockEl !== null &&
					(lockEl === (this.hostEl as unknown) || lockEl === this.rootEl) &&
					this.lastRequestedPointerLockNodeId !== null
				) {
					lockedId = this.lastRequestedPointerLockNodeId;
				}
				if (lockEl === null) {
					this.lastRequestedPointerLockNodeId = null;
				} else if (lockedId !== null) {
					this.pendingPointerLockRequest = null;
					this.viewportActive = true;
					this.lastFocusedNodeId = lockedId;
				}
				this.onEvent?.({
					type: 'pointerlockchange',
					nodeId: lockedId ?? 0,
					bubbles: Boolean(ev?.bubbles ?? false),
					cancelable: Boolean(ev?.cancelable ?? false),
					pointerLockNodeId: lockedId ?? null,
				});
				if (this.virtualDocument && !this.virtualDocument.isDisposed) {
					this.virtualDocument.dispatchEvent(
						new VirtualCustomEvent('pointerlockchange', {
							bubbles: false,
							cancelable: false,
							detail: { pointerLockNodeId: lockedId ?? null },
						}),
					);
				}
			};
			const handlePointerLockError = (ev: any): void => {
				if (this.disposed) return;
				this.onEvent?.({
					type: 'pointerlockerror',
					nodeId: 0,
					bubbles: Boolean(ev?.bubbles ?? false),
					cancelable: Boolean(ev?.cancelable ?? false),
					pointerLockNodeId: null,
				});
				if (this.virtualDocument && !this.virtualDocument.isDisposed) {
					this.virtualDocument.dispatchEvent(
						new VirtualEvent('pointerlockerror', {
							bubbles: false,
							cancelable: false,
						}),
					);
				}
			};
			const handleFullscreenChange = (ev: any): void => {
				if (this.disposed) return;
				const shadowDocOrRoot = this.shadowRoot as unknown as {
					fullscreenElement?: HostDOMNodeLike | null;
				};
				const hostDocRef = this.hostDoc as unknown as {
					fullscreenElement?: HostDOMNodeLike | null;
				};
				const fsEl =
					shadowDocOrRoot.fullscreenElement ??
					hostDocRef.fullscreenElement ??
					null;
				const fsId = fsEl ? (this.nodeIds.get(fsEl) ?? null) : null;
				this.onEvent?.({
					type: 'fullscreenchange',
					nodeId: fsId ?? 0,
					bubbles: Boolean(ev?.bubbles ?? false),
					cancelable: Boolean(ev?.cancelable ?? false),
					fullscreenNodeId: fsId ?? null,
				});
				if (this.virtualDocument && !this.virtualDocument.isDisposed) {
					const targetNode =
						fsId !== null ? this.virtualDocument.getNodeById(fsId) : null;
					(targetNode ?? this.virtualDocument).dispatchEvent(
						new VirtualCustomEvent('fullscreenchange', {
							bubbles: true,
							cancelable: false,
							detail: { fullscreenNodeId: fsId ?? null },
						}),
					);
				}
			};
			const handleHostOutsideInteract = (ev: any): void => {
				if (this.disposed) return;
				if (!this.isHostEventInsideViewport(ev)) {
					this.viewportActive = false;
				}
			};
			const handleHostSelectionChange = (): void => {
				if (this.disposed) return;
				const active = this.getDeepShadowActiveElement();
				if (!active) return;
				const activeNodeId = this.findNodeId(active);
				if (activeNodeId < 0) return;
				const forwarded: ForwardedViewportEvent = {
					type: 'selectionchange',
					nodeId: activeNodeId,
					bubbles: false,
					cancelable: false,
					value:
						typeof active?.value === 'string'
							? active.value
							: typeof active?.value === 'number'
								? String(active.value)
								: undefined,
				};
				if (typeof active?.selectionStart === 'number') {
					forwarded.selectionStart = active.selectionStart;
				}
				if (typeof active?.selectionEnd === 'number') {
					forwarded.selectionEnd = active.selectionEnd;
				}
				this.dispatchForwardedEvent(forwarded);
			};
			const docListeners: Array<
				[string, (ev: any) => void, boolean?, boolean?]
			> = [
				['pointerlockchange', handlePointerLockChange],
				['pointerlockerror', handlePointerLockError],
				['fullscreenchange', handleFullscreenChange],
				['selectionchange', handleHostSelectionChange],
				['pointerdown', handleHostOutsideInteract],
				['mousedown', handleHostOutsideInteract],
				['focusin', handleHostOutsideInteract],
				[
					'keydown',
					(ev: any) => this.handleHostDocumentKeyEvent('keydown', ev),
				],
				['keyup', (ev: any) => this.handleHostDocumentKeyEvent('keyup', ev)],
				[
					'keypress',
					(ev: any) => this.handleHostDocumentKeyEvent('keypress', ev),
				],
				[
					'mousemove',
					(ev: any) => this.handleHostDocumentPointerEvent('mousemove', ev),
					true,
					true,
				],
				[
					'pointermove',
					(ev: any) => this.handleHostDocumentPointerEvent('pointermove', ev),
					true,
					true,
				],
				[
					'pointerrawupdate',
					(ev: any) =>
						this.handleHostDocumentPointerEvent('pointerrawupdate', ev),
					true,
					true,
				],
				[
					'mousedown',
					(ev: any) => this.handleHostDocumentPointerEvent('mousedown', ev),
					false,
					true,
				],
				[
					'mouseup',
					(ev: any) => this.handleHostDocumentPointerEvent('mouseup', ev),
					false,
					true,
				],
				[
					'pointerup',
					(ev: any) => this.handleHostDocumentPointerEvent('pointerup', ev),
					false,
					true,
				],
				[
					'pointercancel',
					(ev: any) => this.handleHostDocumentPointerEvent('pointercancel', ev),
					false,
					true,
				],
				[
					'touchmove',
					(ev: any) => this.handleHostDocumentTouchEvent('touchmove', ev),
					true,
					true,
				],
				[
					'touchend',
					(ev: any) => this.handleHostDocumentTouchEvent('touchend', ev),
					false,
					true,
				],
				[
					'touchcancel',
					(ev: any) => this.handleHostDocumentTouchEvent('touchcancel', ev),
					false,
					true,
				],
				[
					'wheel',
					(ev: any) => this.handleHostDocumentPointerEvent('wheel', ev),
					true,
					true,
				],
			];
			for (let i = 0; i < docListeners.length; i++) {
				const entry = docListeners[i];
				const type = entry[0];
				const fn = entry[1];
				const useCapture = Boolean(entry[3]);
				const listenerOpts = entry[2]
					? { capture: useCapture, passive: true }
					: useCapture;
				this.hostDoc.addEventListener(type, fn, listenerOpts);
				this.boundListeners.push({
					type,
					fn,
					capture: useCapture,
					target: 'doc',
				});
			}
		}

		// Observe viewport container resizes (including 0x0 hidden tab -> visible
		// transitions and window resizes) so guest window.innerWidth/innerHeight
		// and fullscreen canvases always stay in sync.
		if (typeof ResizeObserver === 'function') {
			try {
				const ro = new ResizeObserver((entries) => {
					if (this.disposed) return;
					const rect = entries[entries.length - 1]?.contentRect;
					const w = rect ? Math.round(rect.width) : 0;
					const h = rect ? Math.round(rect.height) : 0;
					if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
						this.reportViewportResize(w, h, undefined, true);
					} else {
						this.notifyViewportResize();
					}
				});
				ro.observe(this.rootEl as unknown as Element);
				this.resizeObserver = ro;
			} catch {
				// Ignore in synthetic host environments without real DOM Elements.
			}
		}
		if (
			typeof window !== 'undefined' &&
			typeof window.addEventListener === 'function'
		) {
			const onWinResize = (): void => {
				if (!this.disposed) this.notifyViewportResize();
			};
			window.addEventListener('resize', onWinResize);
			this.windowResizeCleanup = () => {
				window.removeEventListener('resize', onWinResize);
			};
		}

		// Measure initial viewport dimensions synchronously when already laid out
		// so initial `@media` sheets and `--vdom-vw`/`--vdom-vh` match immediately.
		// Even when 0x0/hidden, seed mediaEnv so color-scheme and preference
		// queries evaluate accurately from the first stylesheet.
		const initialSize = this.measureHostViewport();
		const initialDpr = this.getHostDpr();
		if (initialSize.width > 0 && initialSize.height > 0) {
			this.applyViewportDimensions(
				initialSize.width,
				initialSize.height,
				initialDpr,
				false,
			);
		} else {
			this.mediaEnv = this.buildMediaEnv(1280, 720, initialDpr);
			this.scopeCssOptions.mediaEnv = this.mediaEnv;
		}
	}

	private buildResetSheetCss(): string {
		const hostScheme = this.hasExplicitColorScheme
			? this.hostColorScheme
			: 'inherit';
		const rawEffectiveScheme = this.pageColorScheme ?? hostScheme;
		const effectiveScheme = this.hasExplicitColorScheme
			? resolveDualColorScheme(rawEffectiveScheme, this.hostColorScheme)
			: rawEffectiveScheme;
		// Standard browsers paint a light (#ffffff) canvas unless the guest page
		// explicitly opts into dark via <meta name="color-scheme"> (or sets its own
		// html/body background, which syncRootBackground propagates as an inline
		// style on .stomp-root and overrides this @layer stomp-reset default).
		const pageAllowsDark =
			this.pageColorScheme !== null && /\bdark\b/i.test(effectiveScheme);
		let css = buildHostResetCSS({
			rootClass: this.rootClass,
			htmlClass: this.htmlClass,
			bodyClass: this.bodyClass,
			colorScheme: hostScheme,
		});
		css = css.replace(
			`:host { all: initial; color-scheme: ${hostScheme};`,
			`:host { all: initial; color-scheme: revert-layer;`,
		);
		const rootCanvasRule = this.transparentCanvas
			? `\n.${this.rootClass} { background-color: transparent; }`
			: pageAllowsDark
				? `\n.${this.rootClass} { background-color: Canvas; }`
				: `\n.${this.rootClass} { color-scheme: light; background-color: #ffffff; color: CanvasText; }`;
		css = css.replace(
			'@layer stomp-reset {',
			`${rootCanvasRule.trimStart()}\n@layer stomp-reset {\n:host { color-scheme: ${effectiveScheme}; }`,
		);
		return css;
	}

	/** Applies `<meta name="color-scheme">` via the ShadowRoot `@layer stomp-reset` `:host` rule. */
	setPageColorScheme(scheme: string | null): void {
		if (this.disposed) return;
		const next = sanitizeColorSchemeValue(scheme);
		if (next === this.pageColorScheme) return;
		this.pageColorScheme = next;
		this.sheets.set(0, this.buildResetSheetCss());
		this.dirtySheetIds.add(0);
		this.sheetsDirty = true;
		this.syncStyleSheets();
	}

	/** Applies or clears scoped cosmetic CSS inside the viewport's ShadowRoot. */
	setCosmeticCss(css: string): void {
		if (this.disposed) return;
		const trimmed = css.trim();
		if (!trimmed) {
			const deletedSheet = this.sheets.delete(COSMETIC_SHEET_ID);
			const deletedRaw = this.rawSheets.delete(COSMETIC_SHEET_ID);
			const deletedDirty = this.dirtySheetIds.delete(COSMETIC_SHEET_ID);
			this.constructedSheets.delete(COSMETIC_SHEET_ID);
			const fallbackEl = this.fallbackStyleNodes.get(COSMETIC_SHEET_ID);
			if (fallbackEl) {
				fallbackEl.parentNode?.removeChild(fallbackEl);
				this.fallbackStyleNodes.delete(COSMETIC_SHEET_ID);
			}
			if (deletedSheet || deletedRaw || deletedDirty) {
				this.lastAdoptedSheets = null;
				this.sheetsDirty = true;
				this.scheduleFlush();
			}
			return;
		}
		const scoped = scopeCSS(trimmed, this.scopeCssOptions);
		this.rawSheets.set(COSMETIC_SHEET_ID, trimmed);
		this.sheets.set(COSMETIC_SHEET_ID, scoped.css);
		this.dirtySheetIds.add(COSMETIC_SHEET_ID);
		this.sheetsDirty = true;
		this.scheduleFlush();
	}

	/** Installs compiled procedural cosmetic filters (e.g. `:has-text()`) run against the ShadowRoot. */
	setCosmeticProcedural(rawFilters: string[], pagePath = ''): void {
		if (this.disposed) return;
		const compiled: CompiledFilter[] = [];
		for (const raw of rawFilters) {
			const f = compileFilter(raw);
			if (!f || f.css !== undefined) continue;
			compiled.push(f);
		}
		this.cosmeticProceduralFilters = compiled;
		this.cosmeticProceduralPath = pagePath;
		this.cosmeticProceduralApplied = new WeakSet<Element>();
		if (compiled.length > 0) {
			this.scheduleCosmeticProcedural();
		} else if (this.cosmeticProceduralTimer !== null) {
			clearTimeout(this.cosmeticProceduralTimer);
			this.cosmeticProceduralTimer = null;
		}
	}

	resetCosmeticClassIdState(): void {
		this.cosmeticSeenClasses.clear();
		this.cosmeticSeenIds.clear();
		this.cosmeticPendingClasses.clear();
		this.cosmeticPendingIds.clear();
		if (this.cosmeticClassIdTimer !== null) {
			clearTimeout(this.cosmeticClassIdTimer);
			this.cosmeticClassIdTimer = null;
		}
	}

	private recordCosmeticClasses(trimmed: string): void {
		if (!this.onCosmeticClassIds || !trimmed) return;
		let added = false;
		let start = 0;
		for (let i = 0; i <= trimmed.length; i++) {
			if (i === trimmed.length || trimmed.charCodeAt(i) <= 32) {
				if (i > start) {
					const tok = trimmed.slice(start, i);
					if (
						tok !== this.rootClass &&
						tok !== this.htmlClass &&
						tok !== this.bodyClass &&
						!this.cosmeticSeenClasses.has(tok)
					) {
						this.cosmeticSeenClasses.add(tok);
						this.cosmeticPendingClasses.add(tok);
						added = true;
					}
				}
				start = i + 1;
			}
		}
		if (added) this.scheduleCosmeticClassIdFlush();
	}

	private recordCosmeticId(rawId: string): void {
		if (!this.onCosmeticClassIds || !rawId) return;
		const id = rawId.trim();
		if (!id || this.cosmeticSeenIds.has(id)) return;
		this.cosmeticSeenIds.add(id);
		this.cosmeticPendingIds.add(id);
		this.scheduleCosmeticClassIdFlush();
	}

	private scheduleCosmeticClassIdFlush(): void {
		if (this.cosmeticClassIdTimer !== null || !this.onCosmeticClassIds) return;
		this.cosmeticClassIdTimer = setTimeout(() => {
			this.cosmeticClassIdTimer = null;
			if (this.disposed || !this.onCosmeticClassIds) return;
			if (
				this.cosmeticPendingClasses.size === 0 &&
				this.cosmeticPendingIds.size === 0
			) {
				return;
			}
			const classCount = this.cosmeticPendingClasses.size;
			const classes =
				classCount === 0
					? []
					: classCount === 1
						? [this.cosmeticPendingClasses.values().next().value!]
						: Array.from(this.cosmeticPendingClasses);
			const idCount = this.cosmeticPendingIds.size;
			const ids =
				idCount === 0
					? []
					: idCount === 1
						? [this.cosmeticPendingIds.values().next().value!]
						: Array.from(this.cosmeticPendingIds);
			this.cosmeticPendingClasses.clear();
			this.cosmeticPendingIds.clear();
			this.onCosmeticClassIds(classes, ids);
		}, 40);
	}

	private scheduleCosmeticProcedural(): void {
		if (
			this.cosmeticProceduralTimer !== null ||
			this.cosmeticProceduralFilters.length === 0
		) {
			return;
		}
		this.cosmeticProceduralTimer = setTimeout(() => {
			this.cosmeticProceduralTimer = null;
			this.runCosmeticProcedural();
		}, 40);
	}

	private runCosmeticProcedural(): void {
		if (this.disposed || this.cosmeticProceduralFilters.length === 0) return;
		const root = this.rootEl as unknown as Document;
		if (!root || typeof root.querySelectorAll !== 'function') return;
		const dom: ProceduralDom = {
			document: root,
			path: this.cosmeticProceduralPath,
			queryAll: (scope, sel) => {
				try {
					return Array.from(
						(scope as ParentNode).querySelectorAll(sel),
					) as Element[];
				} catch {
					return [];
				}
			},
			parent: (el) => {
				const p = el.parentElement;
				return p === (this.rootEl as unknown) ? null : p;
			},
			closest: (el, sel) => {
				try {
					const m = el.closest(sel);
					return m && (this.rootEl as unknown as Node).contains(m) ? m : null;
				} catch {
					return null;
				}
			},
			text: (el) => el.textContent ?? '',
			attributes: (el) => {
				const attrs = el.attributes;
				const out: [string, string][] = new Array(attrs.length);
				for (let i = 0; i < attrs.length; i++) {
					const a = attrs[i];
					out[i] = [a.name, a.value];
				}
				return out;
			},
			computed: (el, pseudo, prop) => {
				try {
					return globalThis.getComputedStyle(el, pseudo).getPropertyValue(prop);
				} catch {
					return '';
				}
			},
			xpath: () => [],
			remove: (el) => {
				el.parentNode?.removeChild(el);
			},
			removeAttribute: (el, name) => {
				el.removeAttribute(name);
			},
			removeClass: (el, name) => {
				el.classList.remove(name);
			},
			style: (el, decls) => {
				const st = (el as HTMLElement).style;
				if (!st) return;
				const len = decls.length;
				let start = 0;
				while (start <= len) {
					const semi = decls.indexOf(';', start);
					const end = semi === -1 ? len : semi;
					const colon = decls.indexOf(':', start);
					if (colon > start && colon < end) {
						const prop = decls.slice(start, colon).trim();
						if (prop) {
							let val = decls.slice(colon + 1, end).trim();
							let prio = '';
							const vLen = val.length;
							if (
								vLen >= 10 &&
								val.charCodeAt(vLen - 10) === 33 &&
								(val.charCodeAt(vLen - 9) | 32) === 105 &&
								(val.charCodeAt(vLen - 8) | 32) === 109 &&
								(val.charCodeAt(vLen - 7) | 32) === 112 &&
								(val.charCodeAt(vLen - 6) | 32) === 111 &&
								(val.charCodeAt(vLen - 5) | 32) === 114 &&
								(val.charCodeAt(vLen - 4) | 32) === 116 &&
								(val.charCodeAt(vLen - 3) | 32) === 97 &&
								(val.charCodeAt(vLen - 2) | 32) === 110 &&
								(val.charCodeAt(vLen - 1) | 32) === 116
							) {
								val = val.slice(0, vLen - 10).trim();
								prio = 'important';
							}
							st.setProperty(prop, val, prio);
						}
					}
					if (semi === -1) break;
					start = semi + 1;
				}
			},
		};
		for (const filter of this.cosmeticProceduralFilters) {
			let matches: Element[];
			try {
				matches = filter.matches(dom);
			} catch {
				continue;
			}
			for (const el of matches) {
				if (this.cosmeticProceduralApplied.has(el)) continue;
				this.cosmeticProceduralApplied.add(el);
				try {
					if (filter.hides) {
						(el as HTMLElement).style?.setProperty(
							'display',
							'none',
							'important',
						);
					} else {
						filter.act(el, dom);
					}
				} catch {
					// Keep processing remaining procedural matches.
				}
			}
		}
	}

	/** Marks whether an active SharedArrayBuffer layout bridge handles on-demand layout reads. */
	setSyncLayoutActive(active: boolean): void {
		this.syncLayoutActive = active;
		for (const child of this.childViewports.values()) {
			child.setSyncLayoutActive(active);
		}
	}

	private getHostDpr(): number {
		return typeof window !== 'undefined' &&
			typeof window.devicePixelRatio === 'number' &&
			window.devicePixelRatio > 0
			? window.devicePixelRatio
			: 1;
	}

	private measureHostViewport(): { width: number; height: number } {
		const measureEl = (target: unknown): { width: number; height: number } => {
			if (!target || typeof target !== 'object') return { width: 0, height: 0 };
			const el = target as {
				getBoundingClientRect?: () => { width: number; height: number };
				clientWidth?: number;
				clientHeight?: number;
			};
			// Prefer clientWidth/clientHeight over getBoundingClientRect so
			// vertical scrollbar width is excluded from --vdom-vw/--vdom-vh.
			let w = Math.round(el.clientWidth || 0);
			let h = Math.round(el.clientHeight || 0);
			if (
				(w <= 0 || h <= 0) &&
				typeof el.getBoundingClientRect === 'function'
			) {
				const rect = el.getBoundingClientRect();
				if (w <= 0) w = Math.round(rect.width || 0);
				if (h <= 0) h = Math.round(rect.height || 0);
			}
			return { width: w, height: h };
		};
		const fromRoot = measureEl(this.rootEl);
		if (fromRoot.width > 0 && fromRoot.height > 0) return fromRoot;
		return measureEl(this.hostEl);
	}

	private buildMediaEnv(
		width: number,
		height: number,
		dpr: number,
	): MediaQueryEnv {
		const env: MediaQueryEnv = {
			width,
			height,
			colorScheme: this.hostColorScheme,
			mediaType: 'screen',
			dpr,
			reducedMotion: this.hostReducedMotion,
			forcedColors: this.hostForcedColors,
		};
		if (this.hostPrefersContrast !== undefined) {
			env.prefersContrast = this.hostPrefersContrast;
		}
		if (this.hostPrefersReducedTransparency !== undefined) {
			env.prefersReducedTransparency = this.hostPrefersReducedTransparency;
		}
		if (this.hostInvertedColors !== undefined) {
			env.invertedColors = this.hostInvertedColors;
		}
		if (this.hostColorGamut !== undefined) {
			env.colorGamut = this.hostColorGamut;
		}
		if (this.hostHover !== undefined) env.hover = this.hostHover;
		if (this.hostAnyHover !== undefined) env.anyHover = this.hostAnyHover;
		if (this.hostPointer !== undefined) env.pointer = this.hostPointer;
		if (this.hostAnyPointer !== undefined) env.anyPointer = this.hostAnyPointer;
		return env;
	}

	private markMediaAncestorsDirty(): void {
		if (this.mediaNodeIds.size === 0) return;
		for (const mediaId of this.mediaNodeIds) {
			this.dirtyLayoutNodeIds.add(mediaId);
			let cur = this.getNode(mediaId)?.parentNode ?? null;
			let depth = 0;
			while (cur && depth < 12) {
				const parentId = this.nodeIds.get(cur);
				if (parentId !== undefined && parentId > 0) {
					this.dirtyLayoutNodeIds.add(parentId);
				}
				cur =
					cur.parentNode ??
					(cur as unknown as { host?: HostDOMNodeLike }).host ??
					null;
				depth++;
			}
		}
	}

	private rescopeMediaDependentState(): void {
		for (const [k, v] of this.shadowSheetScopeCache) {
			if (v.hasMediaRules) this.shadowSheetScopeCache.delete(k);
		}
		let rescopedAny = false;
		if (this.mediaDependentSheetIds.size > 0) {
			for (const sid of this.mediaDependentSheetIds) {
				this.rescopeSheet(sid, 0, true);
				rescopedAny = true;
			}
		}
		if (
			this.shadowRootSheets.size > 0 &&
			this.mediaDependentShadowSheets.size > 0
		) {
			for (const [srNodeId, srMap] of this.shadowRootSheets) {
				if (!this.nativeShadowRoots.has(srNodeId)) continue;
				for (const [sid, rawCss] of srMap) {
					if (!this.mediaDependentShadowSheets.has(sid)) continue;
					this.applyShadowRootSheet(srNodeId, sid, rawCss, 0, true);
					rescopedAny = true;
				}
			}
		}
		if (
			rescopedAny ||
			this.hostFontStylesDirty ||
			this.hostPropertyStylesDirty
		) {
			this.syncHostFontStyles();
			this.syncHostPropertyStyles();
		}
		if (rescopedAny || this.sheetsDirty) {
			this.scheduleFlush();
		}
		if (this.sourceMediaAttrs.size > 0 && this.mediaEnv) {
			for (const [nodeId, rawMedia] of this.sourceMediaAttrs.entries()) {
				const el = this.getNode(nodeId) as HostDOMElementLike | undefined;
				if (!el || el.nodeType !== 1) continue;
				const matches = evaluateMediaQuery(rawMedia, this.mediaEnv);
				el.setAttribute('media', matches ? 'all' : 'not all');
				if (matches) {
					this.flushSkippedSourceSrcset(nodeId, el);
				}
			}
		}
	}

	private scheduleDebouncedMediaRescope(): void {
		if (this.disposed) return;
		if (this.rescopeDebounceTimer !== null) {
			clearTimeout(this.rescopeDebounceTimer);
		}
		this.rescopeDebounceTimer = setTimeout(() => {
			this.rescopeDebounceTimer = null;
			if (this.disposed) return;
			this.rescopeMediaDependentState();
			if (this.sheetsDirty) {
				this.sheetsDirty = false;
				this.rootOverflowDirty = true;
				this.rootBackgroundDirty = true;
				this.syncStyleSheets();
				if (!this.renderBlocked) {
					this.syncRootStyles();
				}
			}
			for (const rootId of this.rootRoles.keys()) {
				this.dirtyLayoutNodeIds.add(rootId);
			}
			this.markMediaAncestorsDirty();
			if (!this.renderBlocked) {
				this.syncDirtyLayouts(true);
			}
			this.onViewportResize?.(
				this.lastReportedViewportW,
				this.lastReportedViewportH,
				this.lastReportedViewportDpr,
			);
		}, RESIZE_RESCOPE_DEBOUNCE_MS);
	}

	private applyViewportDimensions(
		width: number,
		height: number,
		dpr: number,
		notifyCallback: boolean,
		deferRescope = false,
	): void {
		if (this.disposed || width <= 0 || height <= 0) return;
		const effectiveDpr =
			Number.isFinite(dpr) && dpr > 0
				? dpr
				: (this.hostDprOverride ?? this.getHostDpr());
		if (
			width === this.lastReportedViewportW &&
			height === this.lastReportedViewportH &&
			effectiveDpr === this.lastReportedViewportDpr
		) {
			return;
		}
		this.lastReportedViewportW = width;
		this.lastReportedViewportH = height;
		this.lastReportedViewportDpr = effectiveDpr;
		this.mediaEnv = this.buildMediaEnv(width, height, effectiveDpr);
		this.scopeCssOptions.mediaEnv = this.mediaEnv;
		this.rootEl.style.setProperty('--vdom-vw', `${width / 100}px`);
		this.rootEl.style.setProperty('--vdom-vh', `${height / 100}px`);

		if (deferRescope) {
			this.scheduleDebouncedMediaRescope();
		} else {
			if (this.rescopeDebounceTimer !== null) {
				clearTimeout(this.rescopeDebounceTimer);
				this.rescopeDebounceTimer = null;
			}
			this.rescopeMediaDependentState();
		}
		this.cachedMoveOrigin = null;
		if (notifyCallback) {
			// Re-measure mounted <canvas> elements, their ancestor containers, and
			// document roots so percentage/flex/grid/viewport-sized canvases and
			// ResizeObserver targets receive fresh rects BEFORE VIEWPORT_RESIZE.
			for (const rootId of this.rootRoles.keys()) {
				this.dirtyLayoutNodeIds.add(rootId);
			}
			for (const canvasId of this.canvasNodeIds) {
				this.dirtyLayoutNodeIds.add(canvasId);
				let cur = this.getNode(canvasId)?.parentNode ?? null;
				let depth = 0;
				while (cur && depth < 16) {
					const parentId = this.nodeIds.get(cur);
					if (parentId !== undefined && parentId > 0) {
						this.dirtyLayoutNodeIds.add(parentId);
					}
					cur = cur.parentNode ?? null;
					depth++;
				}
			}
			this.markMediaAncestorsDirty();
			this.syncDirtyLayouts(true);
			this.onViewportResize?.(width, height, effectiveDpr);
		}
	}

	private reportViewportResize(
		width: number,
		height: number,
		dpr?: number,
		deferRescope = false,
	): void {
		this.applyViewportDimensions(
			width,
			height,
			dpr ?? this.getHostDpr(),
			true,
			deferRescope,
		);
	}

	/** Explicitly updates host media preferences and rescopes `@media`-dependent sheets and `:host` color-scheme. */
	setMediaPreferences(prefs: HostMediaPreferences): void {
		if (this.disposed || !prefs) return;
		let changed = false;
		let colorSchemeChanged = false;
		if (
			(prefs.colorScheme === 'light' || prefs.colorScheme === 'dark') &&
			(!this.hasExplicitColorScheme ||
				prefs.colorScheme !== this.hostColorScheme)
		) {
			this.hostColorScheme = prefs.colorScheme;
			this.hasExplicitColorScheme = true;
			changed = true;
			colorSchemeChanged = true;
		}
		if (
			(prefs.reducedMotion === 'no-preference' ||
				prefs.reducedMotion === 'reduce') &&
			prefs.reducedMotion !== this.hostReducedMotion
		) {
			this.hostReducedMotion = prefs.reducedMotion;
			changed = true;
		}
		if (
			(prefs.forcedColors === 'none' || prefs.forcedColors === 'active') &&
			prefs.forcedColors !== this.hostForcedColors
		) {
			this.hostForcedColors = prefs.forcedColors;
			changed = true;
		}
		if (
			prefs.prefersContrast !== undefined &&
			prefs.prefersContrast !== this.hostPrefersContrast
		) {
			this.hostPrefersContrast = prefs.prefersContrast;
			changed = true;
		}
		if (
			prefs.prefersReducedTransparency !== undefined &&
			prefs.prefersReducedTransparency !== this.hostPrefersReducedTransparency
		) {
			this.hostPrefersReducedTransparency = prefs.prefersReducedTransparency;
			changed = true;
		}
		if (
			prefs.invertedColors !== undefined &&
			prefs.invertedColors !== this.hostInvertedColors
		) {
			this.hostInvertedColors = prefs.invertedColors;
			changed = true;
		}
		if (
			prefs.colorGamut !== undefined &&
			prefs.colorGamut !== this.hostColorGamut
		) {
			this.hostColorGamut = prefs.colorGamut;
			changed = true;
		}
		if (prefs.hover !== undefined && prefs.hover !== this.hostHover) {
			this.hostHover = prefs.hover;
			changed = true;
		}
		if (prefs.anyHover !== undefined && prefs.anyHover !== this.hostAnyHover) {
			this.hostAnyHover = prefs.anyHover;
			changed = true;
		}
		if (prefs.pointer !== undefined && prefs.pointer !== this.hostPointer) {
			this.hostPointer = prefs.pointer;
			changed = true;
		}
		if (
			prefs.anyPointer !== undefined &&
			prefs.anyPointer !== this.hostAnyPointer
		) {
			this.hostAnyPointer = prefs.anyPointer;
			changed = true;
		}
		const rawDpr = prefs.dpr ?? prefs.devicePixelRatio;
		if (
			typeof rawDpr === 'number' &&
			Number.isFinite(rawDpr) &&
			rawDpr > 0 &&
			rawDpr !== this.lastReportedViewportDpr
		) {
			this.hostDprOverride = rawDpr;
			this.lastReportedViewportDpr = rawDpr;
			changed = true;
		}
		if (!changed) return;

		const w =
			this.lastReportedViewportW > 0 ? this.lastReportedViewportW : 1280;
		const h = this.lastReportedViewportH > 0 ? this.lastReportedViewportH : 720;
		const dpr =
			this.hostDprOverride ??
			(this.lastReportedViewportDpr > 0
				? this.lastReportedViewportDpr
				: this.getHostDpr());
		this.mediaEnv = this.buildMediaEnv(w, h, dpr);
		this.scopeCssOptions.mediaEnv = this.mediaEnv;

		if (colorSchemeChanged) {
			this.sheets.set(0, this.buildResetSheetCss());
			this.dirtySheetIds.add(0);
			this.sheetsDirty = true;
			this.syncStyleSheets();
		}

		this.rescopeMediaDependentState();
		for (const child of this.childViewports.values()) {
			child.setMediaPreferences(prefs);
		}
	}

	/** Handles `MEDIA_ENV_UPDATE` control messages by updating live media preferences. */
	handleMediaEnvUpdate(msg: Record<string, unknown>): boolean {
		if (this.disposed || !msg || typeof msg !== 'object') return false;
		const kind = msg.kind ?? msg.type;
		if (kind !== undefined && kind !== 'MEDIA_ENV_UPDATE') return false;
		const rawEnv =
			msg.mediaEnv && typeof msg.mediaEnv === 'object'
				? (msg.mediaEnv as Record<string, unknown>)
				: msg;
		const prefs: HostMediaPreferences = {};
		if (rawEnv.colorScheme === 'light' || rawEnv.colorScheme === 'dark') {
			prefs.colorScheme = rawEnv.colorScheme;
		}
		if (
			rawEnv.reducedMotion === 'no-preference' ||
			rawEnv.reducedMotion === 'reduce'
		) {
			prefs.reducedMotion = rawEnv.reducedMotion;
		}
		if (rawEnv.forcedColors === 'none' || rawEnv.forcedColors === 'active') {
			prefs.forcedColors = rawEnv.forcedColors;
		}
		if (
			rawEnv.prefersContrast === 'no-preference' ||
			rawEnv.prefersContrast === 'more' ||
			rawEnv.prefersContrast === 'less' ||
			rawEnv.prefersContrast === 'custom'
		) {
			prefs.prefersContrast = rawEnv.prefersContrast;
		}
		if (
			rawEnv.prefersReducedTransparency === 'no-preference' ||
			rawEnv.prefersReducedTransparency === 'reduce'
		) {
			prefs.prefersReducedTransparency = rawEnv.prefersReducedTransparency;
		}
		if (
			rawEnv.invertedColors === 'none' ||
			rawEnv.invertedColors === 'inverted'
		) {
			prefs.invertedColors = rawEnv.invertedColors;
		}
		if (
			rawEnv.colorGamut === 'srgb' ||
			rawEnv.colorGamut === 'p3' ||
			rawEnv.colorGamut === 'rec2020'
		) {
			prefs.colorGamut = rawEnv.colorGamut;
		}
		if (rawEnv.hover === 'hover' || rawEnv.hover === 'none') {
			prefs.hover = rawEnv.hover;
		}
		if (rawEnv.anyHover === 'hover' || rawEnv.anyHover === 'none') {
			prefs.anyHover = rawEnv.anyHover;
		}
		if (
			rawEnv.pointer === 'fine' ||
			rawEnv.pointer === 'coarse' ||
			rawEnv.pointer === 'none'
		) {
			prefs.pointer = rawEnv.pointer;
		}
		if (
			rawEnv.anyPointer === 'fine' ||
			rawEnv.anyPointer === 'coarse' ||
			rawEnv.anyPointer === 'none'
		) {
			prefs.anyPointer = rawEnv.anyPointer;
		}
		const dpr = rawEnv.dpr ?? rawEnv.devicePixelRatio;
		if (typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0) {
			prefs.dpr = dpr;
		}
		this.setMediaPreferences(prefs);
		return true;
	}

	/** Explicitly updates the viewport dimensions, rescoping `@media` sheets and notifying listeners. */
	setViewportSize(width: number, height: number, dpr?: number): void {
		const w = Math.round(width);
		const h = Math.round(height);
		if (w > 0 && h > 0) {
			this.reportViewportResize(w, h, dpr);
		}
	}

	/** Returns the last measured viewport dimensions. */
	get viewportSize(): { width: number; height: number; dpr: number } {
		return {
			width: this.lastReportedViewportW,
			height: this.lastReportedViewportH,
			dpr: this.lastReportedViewportDpr || this.getHostDpr(),
		};
	}

	notifyViewportResize(): void {
		if (this.disposed) return;
		const { width: w, height: h } = this.measureHostViewport();
		if (w > 0 && h > 0) {
			this.reportViewportResize(w, h);
		}
	}

	private readonly microtaskCancels = new Map<number, () => void>();

	get isDisposed(): boolean {
		return this.disposed;
	}

	get mountedNodeCount(): number {
		return this.nodes.size;
	}

	get appliedStyleSheetTexts(): string[] {
		const sheets = this.sheets;
		const out = new Array<string>(sheets.size);
		let idx = 0;
		for (const css of sheets.values()) {
			out[idx++] = css;
		}
		return out;
	}

	enqueue(commands: readonly MutationCommand[]): void {
		if (this.disposed || commands.length === 0) return;
		for (let i = 0; i < commands.length; i++) {
			this.pending.push(commands[i]);
		}
		this.pendingNeedsCoalesce = true;
		this.scheduleFlush();
	}

	private enqueuePreCoalesced(commands: MutationCommand[]): void {
		if (this.disposed || commands.length === 0) return;
		if (this.pending.length === 0) {
			this.pending = commands;
			this.pendingNeedsCoalesce = false;
		} else {
			for (let i = 0; i < commands.length; i++) {
				this.pending.push(commands[i]);
			}
			this.pendingNeedsCoalesce = true;
		}
		this.scheduleFlush();
	}

	enqueueFromRing(ring: MutationRing): void {
		if (this.disposed) return;
		const batch = ring.drain();
		if (batch.length > 0) this.enqueuePreCoalesced(batch);
	}

	enqueueTransferable(buffer: ArrayBuffer | Uint8Array): void {
		if (this.disposed) return;
		const batch = decodeMutationBatch(buffer);
		if (batch.length > 0) this.enqueuePreCoalesced(batch);
	}

	private scheduleFlush(): void {
		if (this.pendingFrameId !== null || this.disposed) return;
		this.pendingFrameId = this.scheduleFrame(this.onScheduledFrame);
	}

	private setNode(
		nodeId: number,
		node: HostDOMNodeLike,
		trackReverse: boolean,
	): void {
		this.nodes.set(nodeId, node);
		if (trackReverse) {
			this.nodeIds.set(node, nodeId);
		} else if (nodeId > 0) {
			this.textNodeIds.set(node, nodeId);
		}
		if (
			nodeId >= 0 &&
			nodeId < MAX_NODE_ARRAY_LENGTH &&
			nodeId - this.nodeArray.length <= 4096
		) {
			this.nodeArray[nodeId] = node;
		}
	}

	private setResolvedBlobUrl(
		absUrl: string,
		blobUrl: string,
		owned = this.ownsAssetBlobUrls,
	): void {
		const existing = this.resolvedBlobUrls.get(absUrl);
		if (existing && existing !== blobUrl) {
			if (!this.borrowedBlobUrls.has(existing)) {
				this.revokeBlobUrlSafe(existing);
			}
		}
		if (!owned) {
			this.borrowedBlobUrls.add(blobUrl);
		} else {
			this.borrowedBlobUrls.delete(blobUrl);
		}
		if (FONT_ASSET_URL_RE.test(absUrl)) {
			this.pinnedResolvedBlobUrls.add(absUrl);
		}
		if (
			!this.resolvedBlobUrls.has(absUrl) &&
			this.resolvedBlobUrls.size >= MAX_RESOLVED_BLOB_URLS
		) {
			let oldestKey: string | undefined;
			let firstKey: string | undefined;
			for (const key of this.resolvedBlobUrls.keys()) {
				if (firstKey === undefined) firstKey = key;
				if (!this.pinnedResolvedBlobUrls.has(key)) {
					oldestKey = key;
					break;
				}
			}
			if (oldestKey === undefined) {
				oldestKey = firstKey;
			}
			if (oldestKey !== undefined) {
				const evictedBlob = this.resolvedBlobUrls.get(oldestKey);
				this.resolvedBlobUrls.delete(oldestKey);
				this.pinnedResolvedBlobUrls.delete(oldestKey);
				if (
					evictedBlob &&
					evictedBlob !== blobUrl &&
					!this.borrowedBlobUrls.has(evictedBlob)
				) {
					this.revokeBlobUrlSafe(evictedBlob);
				}
			}
		}
		this.resolvedBlobUrls.set(absUrl, blobUrl);
	}

	private addObservedLayoutNodeId(nodeId: number): void {
		const prevSize = this.observedLayoutNodeIds.size;
		this.observedLayoutNodeIds.add(nodeId);
		if (this.observedLayoutNodeIds.size !== prevSize) {
			this.observedLayoutIdsArray = null;
		}
	}

	private deleteObservedLayoutNodeId(nodeId: number): void {
		if (this.observedLayoutNodeIds.delete(nodeId)) {
			this.observedLayoutIdsArray = null;
		}
	}

	private clearObservedLayoutNodeIds(): void {
		if (this.observedLayoutNodeIds.size > 0) {
			this.observedLayoutNodeIds.clear();
		}
		this.observedLayoutIdsArray = null;
	}

	private clearImageRetryTimers(): void {
		if (this.imageRetryTimers.size === 0) return;
		for (const timerId of this.imageRetryTimers) {
			clearTimeout(timerId);
		}
		this.imageRetryTimers.clear();
	}

	observeLayout(nodeId: number): void {
		if (this.disposed || !Number.isFinite(nodeId) || nodeId <= 0) return;
		this.addObservedLayoutNodeId(nodeId);
		this.dirtyLayoutNodeIds.add(nodeId);
		if (
			this.observedLayoutNodeIds.size <= MAX_OBSERVED_LAYOUT_READS_PER_FRAME
		) {
			this.priorityLayoutNodeIds.add(nodeId);
		}
		if (!this.renderBlocked && (this.geometryCache || this.onLayoutSync)) {
			this.layoutSyncDeferred = true;
			if (typeof this.scheduleFlush === 'function') {
				this.scheduleFlush();
			}
		}
	}

	unobserveLayout(nodeId: number): void {
		this.deleteObservedLayoutNodeId(nodeId);
	}

	clearAssetBlobCache(revoke = true): void {
		this.blobCacheGen += 1;
		if (revoke) {
			for (const blobUrl of this.resolvedBlobUrls.values()) {
				if (!this.borrowedBlobUrls.has(blobUrl)) {
					this.revokeBlobUrlSafe(blobUrl);
				}
			}
		}
		this.resolvedBlobUrls.clear();
		this.borrowedBlobUrls.clear();
		this.pinnedResolvedBlobUrls.clear();
		this.inflightBlobFetches.clear();
		this.failedBlobUrls.clear();
		this.failedImageRetryCounts.clear();
		this.attrResolveGen.clear();
		this.nodeAttrKeys.clear();
	}

	/** Removes a single evicted `blob:` URL entry (e.g. a redirected alias) without revoking a borrowed URL. */
	evictAssetBlobUrl(absUrl: string): void {
		if (!absUrl) return;
		const existing = this.resolvedBlobUrls.get(absUrl);
		this.resolvedBlobUrls.delete(absUrl);
		this.pinnedResolvedBlobUrls.delete(absUrl);
		if (existing && this.borrowedBlobUrls.has(existing)) {
			let stillReferenced = false;
			for (const url of this.resolvedBlobUrls.values()) {
				if (url === existing) {
					stillReferenced = true;
					break;
				}
			}
			if (!stillReferenced) {
				this.borrowedBlobUrls.delete(existing);
			}
		}
	}

	/** Seeds a pre-resolved `blob:` URL (e.g. from `EdgeBundleClient`) into the asset cache. */
	preloadAssetBlobUrl(
		absUrl: string,
		blobUrl: string,
		owned = this.ownsAssetBlobUrls,
	): void {
		if (!absUrl || !blobUrl) return;
		this.failedBlobUrls.delete(absUrl);
		this.setResolvedBlobUrl(absUrl, blobUrl, owned);
	}

	resetForNavigation(newBaseUrl?: string): void {
		if (this.disposed) return;
		if (this.pendingFrameId !== null) {
			this.cancelFrame(this.pendingFrameId);
			this.pendingFrameId = null;
		}
		if (this.pendingMoveFrameId !== null) {
			this.cancelFrame(this.pendingMoveFrameId);
			this.pendingMoveFrameId = null;
		}
		if (this.pendingRescopeFrameId !== null) {
			this.cancelFrame(this.pendingRescopeFrameId);
			this.pendingRescopeFrameId = null;
		}
		if (this.layoutSyncThrottleFrameId !== null) {
			this.cancelFrame(this.layoutSyncThrottleFrameId);
			this.layoutSyncThrottleFrameId = null;
		}
		this.layoutSyncRanThisFrame = false;
		this.layoutSyncDeferred = false;
		this.observedLayoutCursor = 0;
		this.hostFontStylesDirty = false;
		this.hostPropertyStylesDirty = false;
		this.pendingSheetRescopes.clear();
		this.pendingShadowSheetRescopes.clear();
		if (this.rescopeDebounceTimer !== null) {
			clearTimeout(this.rescopeDebounceTimer);
			this.rescopeDebounceTimer = null;
		}
		this.clearImageRetryTimers();
		this.disconnectLazyImgObserver();
		this.resetCosmeticClassIdState();
		if (this.cosmeticProceduralTimer !== null) {
			clearTimeout(this.cosmeticProceduralTimer);
			this.cosmeticProceduralTimer = null;
		}
		this.pendingMoveEvents.clear();
		for (const cancel of this.microtaskCancels.values()) {
			try {
				cancel();
			} catch {
				// Ignore cancel errors during reset/dispose.
			}
		}
		this.microtaskCancels.clear();
		this.pending.length = 0;
		this.pendingNeedsCoalesce = false;
		this.pendingAppends.clear();
		this.pendingChildParent.clear();
		this.pendingRemovedNodes.clear();
		this.dirtyLayoutNodeIds.clear();
		this.clearObservedLayoutNodeIds();
		this.removedLayoutNodeIds.clear();
		this.lastLayoutMetrics.clear();
		this.appendListPool.length = 0;

		for (const overlay of this.hostOverlays.values()) {
			try {
				overlay.dispose();
			} catch {
				// Ignore overlay dispose errors.
			}
		}
		this.hostOverlays.clear();
		this.collapsedNodeIds.clear();
		if (this.hostOverlayLayer && this.hostOverlayLayer.parentNode) {
			this.hostOverlayLayer.parentNode.removeChild(this.hostOverlayLayer);
		}
		this.hostOverlayLayer = null;
		this.disposePaintSurface();

		for (const child of this.childViewports.values()) {
			try {
				child.dispose();
			} catch {
				// Ignore child viewport dispose errors.
			}
		}
		this.childViewports.clear();
		this.childContainers.clear();
		this.inertNodeIds.clear();
		this.svgNodeIds.clear();
		this.svgHrefMirrorNodeIds.clear();
		this.nodeTagNames.clear();
		this.mediaNodeIds.clear();
		this.canvasNodeIds.clear();
		this.cachedMoveOrigin = null;
		this.rootRoles.clear();
		this.rootOverflowDirty = false;
		this.rootBackgroundDirty = false;
		this.overflowPropagatedNodeId = null;
		this.bgPropagatedNodeId = null;
		this.lastRootBgColor = '';
		this.lastRootBgImage = '';
		this.lastRootBgPosition = '';
		this.lastRootBgSize = '';
		this.lastRootBgRepeat = '';
		this.lastRootBgAttachment = '';
		this.rootOverflowX = this.defaultRootOverflow;
		this.rootOverflowY = this.defaultRootOverflow;
		this.rootEl.style.removeProperty('overflow-x');
		this.rootEl.style.removeProperty('overflow-y');
		this.rootEl.style.removeProperty('background-color');
		this.rootEl.style.removeProperty('background-image');
		this.rootEl.style.removeProperty('background-position');
		this.rootEl.style.removeProperty('background-size');
		this.rootEl.style.removeProperty('background-repeat');
		this.rootEl.style.removeProperty('background-attachment');
		this.rootEl.style.setProperty('overflow', this.defaultRootOverflow);
		try {
			if (typeof this.rootEl.scrollTop === 'number') {
				this.rootEl.scrollTop = 0;
			}
			if (typeof this.rootEl.scrollLeft === 'number') {
				this.rootEl.scrollLeft = 0;
			}
		} catch {
			// Ignore read-only scrollTop/scrollLeft on minimal host shims.
		}
		this.recentOverOutInTurn.clear();
		this.transferredCanvases.clear();

		for (const unbind of this.boundMediaNodes.values()) {
			try {
				unbind();
			} catch {
				// Ignore media unbind errors during teardown.
			}
		}
		this.boundMediaNodes.clear();
		for (const unbind of this.imageLoadCleanups.values()) {
			try {
				unbind();
			} catch {
				// Ignore image cleanup errors during teardown.
			}
		}
		this.imageLoadCleanups.clear();
		for (const cleanups of this.innerShadowCleanups.values()) {
			for (const unbind of cleanups) {
				try {
					unbind();
				} catch {
					// Ignore shadow cleanup errors during teardown.
				}
			}
		}
		this.innerShadowCleanups.clear();
		this.priorityLayoutNodeIds.clear();
		this.pendingShadowSheetRescopes.clear();
		if (this.rescopeDebounceTimer !== null) {
			clearTimeout(this.rescopeDebounceTimer);
			this.rescopeDebounceTimer = null;
		}

		for (const entry of this.sourceBuffers.values()) {
			entry.queue.length = 0;
			entry.queueHead = 0;
			for (const unbind of entry.cleanup) {
				try {
					unbind();
				} catch {
					// Ignore SourceBuffer cleanup errors during teardown.
				}
			}
		}
		this.sourceBuffers.clear();

		for (const cleanups of this.mediaSourceCleanups.values()) {
			for (const unbind of cleanups) {
				try {
					unbind();
				} catch {
					// Ignore MediaSource cleanup errors during teardown.
				}
			}
		}
		this.mediaSourceCleanups.clear();

		for (const blobUrl of this.mediaSourceBlobUrls.values()) {
			this.revokeBlobUrlSafe(blobUrl);
		}
		this.mediaSourceBlobUrls.clear();
		this.mediaSources.clear();
		this.pendingMsOpenOps.clear();
		this.pendingSbIds.clear();
		this.pendingSbCommands.clear();
		this.nodeAttachedMs.clear();
		this.detachedMediaNodes.clear();
		this.pendingMediaCommands.clear();
		this.pendingMsAttachCommands.clear();
		this.pendingPlayMediaNodeIds.clear();
		this.autoplayMutedMediaNodeIds.clear();
		this.deferredUnmuteMediaNodeIds.clear();
		this.recentUserValues.clear();
		this.cleanupAudioContexts();

		const rootAny = this.rootEl as unknown as {
			firstChild?: HostDOMNodeLike | null;
			childNodes?: ArrayLike<HostDOMNodeLike>;
			children?: ArrayLike<HostDOMNodeLike>;
		};
		if (rootAny.firstChild !== undefined) {
			while (rootAny.firstChild) {
				this.rootEl.removeChild(rootAny.firstChild);
			}
		} else if (rootAny.childNodes) {
			const list = rootAny.childNodes;
			for (let i = list.length - 1; i >= 0; i--) {
				this.rootEl.removeChild(list[i]);
			}
		} else if (rootAny.children) {
			const list = rootAny.children;
			for (let i = list.length - 1; i >= 0; i--) {
				this.rootEl.removeChild(list[i]);
			}
		}

		this.releaseHostLocks();
		this.releaseAllCapturedPointers();
		this.nodes.clear();
		this.shadowRootNodeIds.clear();
		for (const sr of this.nativeShadowRoots.values()) {
			if ('adoptedStyleSheets' in sr && Array.isArray(sr.adoptedStyleSheets)) {
				sr.adoptedStyleSheets = [];
			}
		}
		this.nativeShadowRoots.clear();
		this.hostNodeShadowRootId.clear();
		this.shadowRootSheets.clear();
		this.shadowRootStyleEls.clear();
		this.sheetShadowRootIds.clear();
		this.nodeArray.length = 0;
		this.setNode(0, this.rootEl, false);
		this.clearAssetBlobCache();
		this.revokedBlobUrls.clear();

		this.pageColorScheme = null;
		// Preserve cosmetic filter sheet across worker RESET so adblock hiding
		// rules applied on navigation survive the initial DOM reset.
		const cosmeticCss = this.sheets.get(COSMETIC_SHEET_ID);
		const cosmeticRaw = this.rawSheets.get(COSMETIC_SHEET_ID);
		this.sheets.clear();
		this.sheets.set(0, this.buildResetSheetCss());
		this.rawSheets.clear();
		if (cosmeticCss !== undefined) {
			this.sheets.set(COSMETIC_SHEET_ID, cosmeticCss);
		}
		if (cosmeticRaw !== undefined) {
			this.rawSheets.set(COSMETIC_SHEET_ID, cosmeticRaw);
		}
		this.sheetBaseUrls.clear();
		this.mediaDependentSheetIds.clear();
		this.mediaDependentShadowSheets.clear();
		this.shadowSheetScopeCache.clear();
		this.sourceMediaAttrs.clear();
		this.skippedSourceSrcsets.clear();
		this.pendingSourceSrcsets.clear();
		this.sheetFontFaces.clear();
		this.sheetProperties.clear();
		this.lastInteractedNodeId = null;
		this.lastFocusedNodeId = null;
		this.pendingFocusNodeId = null;
		this.lastRequestedPointerLockNodeId = null;
		this.pendingPointerLockRequest = null;
		this.activeMouseDrag = false;
		this.activeMouseButtonDown = false;
		this.activeDragNodeId = null;
		this.activeCapturedPointers.clear();
		this.activeTouchDragNodeId = null;
		this.observedNativePointerRawUpdate = false;
		this.removeHostFontStyleEl();
		this.removeHostPropertyStyleEl();
		this.sharedKeyframes.clear();
		this.sharedFonts.clear();
		const baseConstructed = this.constructedSheets.get(0);
		const cosmeticConstructed = this.constructedSheets.get(COSMETIC_SHEET_ID);
		this.constructedSheets.clear();
		if (baseConstructed) {
			this.constructedSheets.set(0, baseConstructed);
		}
		if (cosmeticConstructed) {
			this.constructedSheets.set(COSMETIC_SHEET_ID, cosmeticConstructed);
		}
		const baseFallback = this.fallbackStyleNodes.get(0);
		const cosmeticFallback = this.fallbackStyleNodes.get(COSMETIC_SHEET_ID);
		for (const [sheetId, styleEl] of this.fallbackStyleNodes.entries()) {
			if (
				sheetId !== 0 &&
				sheetId !== COSMETIC_SHEET_ID &&
				styleEl.parentNode
			) {
				styleEl.parentNode.removeChild(styleEl);
			}
		}
		this.fallbackStyleNodes.clear();
		if (baseFallback) {
			this.fallbackStyleNodes.set(0, baseFallback);
		}
		if (cosmeticFallback) {
			this.fallbackStyleNodes.set(COSMETIC_SHEET_ID, cosmeticFallback);
		}
		this.dirtySheetIds.clear();
		this.dirtySheetIds.add(0);
		if (cosmeticCss !== undefined) {
			this.dirtySheetIds.add(COSMETIC_SHEET_ID);
		}
		this.sheetsDirty = false;
		this.lastAdoptedSheets = null;
		this.lastHostFontCss = '';
		this.lastHostPropertyCss = '';
		this.syncStyleSheets();

		if (newBaseUrl) {
			this.setBaseUrl(newBaseUrl);
		}
		this.setRenderBlocked(true);
	}

	get isRenderBlocked(): boolean {
		return this.renderBlocked;
	}

	setRenderBlocked(blocked: boolean, maxWaitMs = 900): void {
		if (this.disposed) return;
		if (this.renderGateTimer !== null) {
			clearTimeout(this.renderGateTimer);
			this.renderGateTimer = null;
		}
		if (blocked) {
			this.renderBlocked = true;
			this.rootEl.style.setProperty('visibility', 'hidden');
			const delay = Number.isFinite(maxWaitMs) ? Math.max(0, maxWaitMs) : 900;
			const timer = setTimeout(() => {
				this.renderGateTimer = null;
				if (!this.disposed && this.renderBlocked) {
					this.setRenderBlocked(false);
				}
			}, delay);
			if (
				typeof timer === 'object' &&
				timer !== null &&
				typeof (timer as { unref?: () => void }).unref === 'function'
			) {
				(timer as { unref: () => void }).unref();
			}
			this.renderGateTimer = timer;
			return;
		}
		this.renderBlocked = false;
		if (
			this.pending.length > 0 ||
			this.pendingAppends.size > 0 ||
			this.pendingFrameId !== null
		) {
			this.flush();
		}
		if (this.sheetsDirty || this.dirtySheetIds.size > 0) {
			this.sheetsDirty = false;
			this.rootOverflowDirty = true;
			this.rootBackgroundDirty = true;
			this.syncStyleSheets();
		}
		this.syncRootStyles();
		if (this.geometryCache || this.onLayoutSync) {
			this.syncDirtyLayouts();
		}
		this.rootEl.style.removeProperty('visibility');
		if (this.pendingFocusNodeId !== null) {
			const focusId = this.pendingFocusNodeId;
			this.pendingFocusNodeId = null;
			this.applyFocusCommand(focusId, true);
		}
	}

	applyFocusCommand(nodeId: number, focused: boolean): void {
		if (this.disposed) return;
		if (focused && this.renderBlocked) {
			this.pendingFocusNodeId = nodeId;
			return;
		}
		if (!focused && this.pendingFocusNodeId === nodeId) {
			this.pendingFocusNodeId = null;
		}
		if (this.pending.length > 0 || this.pendingAppends.size > 0) {
			this.flush();
		}
		const node = this.getNode(nodeId) as
			| (HostDOMElementLike & {
					focus?: (opts?: { preventScroll?: boolean }) => void;
					blur?: () => void;
			  })
			| undefined;
		if (!node || node.nodeType !== 1) return;
		this.suppressFocusEchoDepth += 1;
		try {
			if (focused) {
				if (typeof node.focus === 'function') {
					node.focus({ preventScroll: true });
				}
			} else if (typeof node.blur === 'function') {
				node.blur();
			}
		} catch {
			try {
				if (focused && typeof node.focus === 'function') {
					node.focus();
				}
			} catch {
				// Ignore focus errors in headless or detached hosts.
			}
		} finally {
			this.suppressFocusEchoDepth -= 1;
		}
	}

	applyPopoverCommand(nodeId: number, open: boolean): void {
		if (this.disposed) return;
		if (this.pending.length > 0 || this.pendingAppends.size > 0) {
			this.flush();
		}
		const node = this.getNode(nodeId) as
			| (HostDOMElementLike & {
					showPopover?: () => void;
					hidePopover?: () => void;
			  })
			| undefined;
		if (!node || node.nodeType !== 1) return;
		try {
			if (open) {
				node.showPopover?.();
				if (nodeId > 0) {
					this.flushSubtreeLayout(nodeId, node);
				}
			} else {
				node.hidePopover?.();
			}
		} catch (err) {
			console.warn(
				`[ViewportHost] applyPopoverCommand(${open ? 'show' : 'hide'}, nodeId=${nodeId}) failed:`,
				err,
			);
		}
	}

	applyDialogModalCommand(nodeId: number, modal: boolean): void {
		if (this.disposed) return;
		if (this.pending.length > 0 || this.pendingAppends.size > 0) {
			this.flush();
		}
		const node = this.getNode(nodeId) as
			| (HostDOMElementLike & {
					open?: boolean;
					showModal?: () => void;
					close?: () => void;
			  })
			| undefined;
		if (!node || node.nodeType !== 1) return;
		try {
			if (modal) {
				if (node.open || node.hasAttribute?.('open')) {
					node.removeAttribute('open');
				}
				node.showModal?.();
			} else {
				node.close?.();
			}
		} catch {
			// Ignore dialog modal errors on unsupported or detached elements.
		}
	}

	applyValueSync(nodeId: number, value: string): void {
		if (this.disposed) return;
		if (this.pending.length > 0 || this.pendingAppends.size > 0) {
			this.flush();
		}
		const node = this.getNode(nodeId) as
			| (HostDOMElementLike & {
					value?: string;
					selectionStart?: number | null;
					selectionEnd?: number | null;
					setSelectionRange?: (start: number, end: number) => void;
			  })
			| undefined;
		if (!node || node.nodeType !== 1) return;
		if ('value' in node && node.value !== value) {
			// Guard against stale worker value echoes clobbering active user typing
			// and caret position while the user is actively typing in this control.
			if (this.isNodeFocusedEditable(nodeId, node)) {
				const recent = this.recentUserValues.get(nodeId);
				if (
					recent &&
					recent.history.has(value) &&
					Date.now() - recent.lastInputTime < 1500
				) {
					return;
				}
			}
			const prevValue = typeof node.value === 'string' ? node.value : '';
			const prevStart =
				typeof node.selectionStart === 'number' ? node.selectionStart : null;
			const prevEnd =
				typeof node.selectionEnd === 'number' ? node.selectionEnd : null;
			const wasFocused = this.isNodeFocusedEditable(nodeId, node);
			try {
				node.value = value;
				if (
					wasFocused &&
					prevStart !== null &&
					prevEnd !== null &&
					value.length === prevValue.length
				) {
					if (typeof node.setSelectionRange === 'function') {
						node.setSelectionRange(prevStart, prevEnd);
					} else {
						node.selectionStart = prevStart;
						node.selectionEnd = prevEnd;
					}
				}
			} catch {
				// Ignore read-only value errors (e.g. file inputs).
			}
		}
	}

	private getNode(nodeId: number): HostDOMNodeLike | undefined {
		if (nodeId >= 0 && nodeId < this.nodeArray.length) {
			const cached = this.nodeArray[nodeId];
			if (cached !== undefined) return cached;
		}
		return this.nodes.get(nodeId);
	}

	private canInsertChild(
		parent: HostDOMNodeLike,
		child: HostDOMNodeLike,
	): boolean {
		if (child === parent) return false;
		if (
			parent.nodeType !== 1 &&
			parent.nodeType !== 11 &&
			parent.nodeType !== 9
		) {
			return false;
		}
		const maybeParent = child as { contains?: (node: unknown) => boolean };
		if (typeof maybeParent.contains === 'function') {
			try {
				if (maybeParent.contains(parent)) return false;
			} catch {
				return false;
			}
		}
		return true;
	}

	private queueMediaAncestorsPriority(node: HostDOMNodeLike): void {
		if (this.mediaNodeIds.size === 0 || node.nodeType !== 1) return;
		const mover = node as { contains?: (n: unknown) => boolean };
		for (const mediaId of this.mediaNodeIds) {
			const mediaNode = this.getNode(mediaId);
			if (mediaNode && (mediaNode === node || mover.contains?.(mediaNode))) {
				this.priorityLayoutNodeIds.add(mediaId);
				let cur: HostDOMNodeLike | null = mediaNode.parentNode;
				for (let depth = 0; depth < 12 && cur; depth++) {
					const ancId = this.nodeIds.get(cur);
					if (ancId !== undefined && ancId > 0) {
						this.priorityLayoutNodeIds.add(ancId);
					}
					cur =
						cur.parentNode ??
						(cur as unknown as { host?: HostDOMNodeLike }).host ??
						null;
				}
			}
		}
	}

	private flushPendingParent(parentId: number): void {
		const childIds = this.pendingAppends.get(parentId);
		if (!childIds) return;
		this.pendingAppends.delete(parentId);

		const count = childIds.length;
		for (let i = 0; i < count; i++) {
			const cid = childIds[i];
			this.pendingChildParent.delete(cid);
			if (this.pendingAppends.has(cid)) {
				this.flushPendingParent(cid);
			}
		}

		const parent = this.getNode(parentId);
		if (parent) {
			if (parentId > 0 && this.isLayoutMeasurableNode(parentId, parent)) {
				this.dirtyLayoutNodeIds.add(parentId);
			}
			if (count === 1) {
				const cid = childIds[0];
				const rawChild =
					this.getNode(cid) ?? this.restoreDetachedMediaNode(cid);
				const child = rawChild
					? this.maybePromoteSvgTitle(parentId, cid, rawChild)
					: undefined;
				if (child && this.canInsertChild(parent, child)) {
					this.pendingRemovedNodes.delete(cid);
					if (this.isLayoutMeasurableNode(cid, child)) {
						this.dirtyLayoutNodeIds.add(cid);
					}
					const resumeMedia = this.collectPlayingMediaToResume(child);
					try {
						parent.appendChild(child);
					} catch {
						/* cycle: drop only this move */
					}
					this.resumePlayingMedia(resumeMedia);
					this.queueMediaAncestorsPriority(child);
				}
			} else if (count > 1) {
				const frag = this.hostDoc.createDocumentFragment!();
				const resumeMediaList: Array<{ play?: () => Promise<void> }> = [];
				const appendedChildren: HostDOMNodeLike[] = [];
				let appended = 0;
				for (let i = 0; i < count; i++) {
					const cid = childIds[i];
					const rawChild =
						this.getNode(cid) ?? this.restoreDetachedMediaNode(cid);
					const child = rawChild
						? this.maybePromoteSvgTitle(parentId, cid, rawChild)
						: undefined;
					if (child && this.canInsertChild(parent, child)) {
						this.pendingRemovedNodes.delete(cid);
						if (this.isLayoutMeasurableNode(cid, child)) {
							this.dirtyLayoutNodeIds.add(cid);
						}
						const r = this.collectPlayingMediaToResume(child);
						for (let ri = 0; ri < r.length; ri++) {
							resumeMediaList.push(r[ri]);
						}
						frag.appendChild(child);
						appendedChildren.push(child);
						appended++;
					}
				}
				if (appended > 0) {
					try {
						parent.appendChild(frag);
					} catch {
						// Cycle from earlier moves in this batch: append per child.
						for (const ch of appendedChildren) {
							if (!this.canInsertChild(parent, ch)) continue;
							try {
								parent.appendChild(ch);
							} catch {
								/* skip */
							}
						}
					}
					if (resumeMediaList.length > 0) {
						this.resumePlayingMedia(resumeMediaList);
					}
					for (let i = 0; i < appendedChildren.length; i++) {
						this.queueMediaAncestorsPriority(appendedChildren[i]);
					}
				}
			}
		}

		childIds.length = 0;
		if (this.appendListPool.length < 256) {
			this.appendListPool.push(childIds);
		}
	}

	private flushPendingForNode(nodeId: number): void {
		const holder = this.pendingChildParent.get(nodeId);
		if (holder !== undefined) {
			this.flushPendingParent(holder);
		}
		if (this.pendingAppends.has(nodeId)) {
			this.flushPendingParent(nodeId);
		}
	}

	private flushAllPendingAppends(): void {
		while (this.pendingAppends.size > 0) {
			const firstParent = this.pendingAppends.keys().next().value;
			if (firstParent === undefined) break;
			this.flushPendingParent(firstParent);
		}
	}

	private applyBatchWithFragments(commands: readonly MutationCommand[]): void {
		const len = commands.length;
		for (let i = 0; i < len; i++) {
			const cmd = commands[i];
			switch (cmd.op) {
				case MUTATION_OP.APPEND: {
					const parentTag = this.nodeTagNames.get(cmd.parentId);
					const childTag = this.nodeTagNames.get(cmd.childId);
					const parentNode = this.getNode(cmd.parentId);
					const bypassFragment =
						this.shadowRootNodeIds.has(cmd.childId) ||
						this.rootRoles.has(cmd.childId) ||
						this.mediaNodeIds.has(cmd.childId) ||
						this.detachedMediaNodes.has(cmd.childId) ||
						(parentTag !== undefined && isFragmentSkipTag(parentTag)) ||
						(childTag !== undefined && isFragmentSkipTag(childTag)) ||
						(parentNode !== undefined &&
							parentNode.nodeType !== 1 &&
							parentNode.nodeType !== 11);
					if (bypassFragment) {
						if (this.pendingAppends.size > 0) {
							this.flushPendingForNode(cmd.parentId);
							this.flushPendingForNode(cmd.childId);
						}
						this.applyCommand(cmd);
						break;
					}
					this.pendingRemovedNodes.delete(cmd.childId);
					const prevParent = this.pendingChildParent.get(cmd.childId);
					if (prevParent !== undefined) {
						this.flushPendingParent(prevParent);
					}
					if (this.pendingAppends.has(cmd.childId)) {
						this.flushPendingParent(cmd.childId);
					}
					let list = this.pendingAppends.get(cmd.parentId);
					if (!list) {
						list = this.appendListPool.pop() ?? [];
						this.pendingAppends.set(cmd.parentId, list);
					}
					list.push(cmd.childId);
					this.pendingChildParent.set(cmd.childId, cmd.parentId);
					break;
				}
				case MUTATION_OP.INSERT_BEFORE: {
					if (this.pendingAppends.size > 0) {
						this.flushPendingForNode(cmd.parentId);
						this.flushPendingForNode(cmd.childId);
						this.flushPendingForNode(cmd.refId);
					}
					this.applyCommand(cmd);
					break;
				}
				case MUTATION_OP.REMOVE: {
					if (this.pendingAppends.size > 0) {
						this.flushPendingForNode(cmd.parentId);
						this.flushPendingForNode(cmd.childId);
					}
					this.applyCommand(cmd);
					break;
				}
				default:
					this.applyCommand(cmd);
					break;
			}
		}
		if (this.pendingAppends.size > 0) {
			this.flushAllPendingAppends();
		}
	}

	flush(): number {
		if (this.disposed) return 0;
		if (this.pendingFrameId !== null) {
			this.cancelFrame(this.pendingFrameId);
			this.pendingFrameId = null;
		}

		// Hot path of a running game: nothing queued, no sheet or layout change.
		if (
			this.pending.length === 0 &&
			this.pendingAppends.size === 0 &&
			!this.sheetsDirty &&
			!this.hostFontStylesDirty &&
			!this.hostPropertyStylesDirty &&
			(this.pendingSheetRescopes.size === 0 ||
				this.pendingRescopeFrameId !== null) &&
			this.dirtyLayoutNodeIds.size === 0 &&
			this.removedLayoutNodeIds.size === 0 &&
			!this.layoutSyncDeferred &&
			this.childViewports.size === 0
		) {
			return 0;
		}

		let applied = 0;
		const len = this.pending.length;
		if (len > 0) {
			const batch = this.pending;
			const needsCoalesce = this.pendingNeedsCoalesce;
			this.pending = [];
			this.pendingNeedsCoalesce = false;
			const coalesced = needsCoalesce ? coalesceMutationBatch(batch) : batch;
			const coalescedLen = coalesced.length;

			this.inFlushBatch = true;
			try {
				if (
					coalescedLen >= 2 &&
					typeof this.hostDoc.createDocumentFragment === 'function'
				) {
					this.applyBatchWithFragments(coalesced);
				} else {
					for (let i = 0; i < coalescedLen; i++) {
						this.applyCommand(coalesced[i]);
					}
				}
			} finally {
				this.inFlushBatch = false;
			}

			if (this.pendingRemovedNodes.size > 0) {
				for (const [removedId, removedNode] of this.pendingRemovedNodes) {
					if (!removedNode.parentNode) {
						this.cleanupRemovedSubtree(removedId, removedNode);
					}
				}
				this.pendingRemovedNodes.clear();
			}

			if (this.pendingSourceSrcsets.size > 0) {
				this.flushPendingSourceSrcsets();
			}

			if (
				(this.pendingSheetRescopes.size > 0 ||
					this.pendingShadowSheetRescopes.size > 0) &&
				this.pendingRescopeFrameId === null
			) {
				this.drainPendingSheetRescopes();
			}
			const hadSheetsDirty = this.sheetsDirty;
			if (this.sheetsDirty) {
				this.sheetsDirty = false;
				this.rootOverflowDirty = true;
				this.rootBackgroundDirty = true;
				this.syncStyleSheets();
			} else {
				if (this.hostFontStylesDirty) {
					this.syncHostFontStyles();
				}
				if (this.hostPropertyStylesDirty) {
					this.syncHostPropertyStyles();
				}
			}
			if (!this.renderBlocked) {
				this.syncRootStyles();
				if (this.geometryCache || this.onLayoutSync) {
					if (hadSheetsDirty) {
						this.markMediaAncestorsDirty();
						if (!this.syncLayoutActive) {
							let requeued = 0;
							for (const nodeId of this.lastLayoutMetrics.keys()) {
								if (requeued >= MAX_SHEETS_DIRTY_REQUEUE_NO_SAB) break;
								this.dirtyLayoutNodeIds.add(nodeId);
								requeued++;
							}
						}
					}
					const hasDirtyLayout =
						this.dirtyLayoutNodeIds.size > 0 ||
						this.removedLayoutNodeIds.size > 0;
					if (
						hasDirtyLayout ||
						this.priorityLayoutNodeIds.size > 0 ||
						hadSheetsDirty ||
						this.layoutSyncDeferred
					) {
						const hadDeferred = this.layoutSyncDeferred;
						this.layoutSyncDeferred = false;
						this.syncDirtyLayouts(hasDirtyLayout || hadDeferred);
					}
				} else {
					this.dirtyLayoutNodeIds.clear();
					this.removedLayoutNodeIds.clear();
					this.layoutSyncDeferred = false;
				}
			}
			applied = coalescedLen;
		} else if (
			this.sheetsDirty ||
			this.hostFontStylesDirty ||
			this.hostPropertyStylesDirty ||
			((this.pendingSheetRescopes.size > 0 ||
				this.pendingShadowSheetRescopes.size > 0) &&
				this.pendingRescopeFrameId === null)
		) {
			if (
				(this.pendingSheetRescopes.size > 0 ||
					this.pendingShadowSheetRescopes.size > 0) &&
				this.pendingRescopeFrameId === null
			) {
				this.drainPendingSheetRescopes();
			}
			const hadSheetsDirty = this.sheetsDirty;
			if (this.sheetsDirty) {
				this.sheetsDirty = false;
				this.rootOverflowDirty = true;
				this.rootBackgroundDirty = true;
				this.syncStyleSheets();
				if (!this.renderBlocked) {
					this.syncRootStyles();
				}
			} else {
				if (this.hostFontStylesDirty) {
					this.syncHostFontStyles();
				}
				if (this.hostPropertyStylesDirty) {
					this.syncHostPropertyStyles();
				}
			}
			if (
				!this.renderBlocked &&
				(this.geometryCache || this.onLayoutSync) &&
				(this.priorityLayoutNodeIds.size > 0 ||
					this.dirtyLayoutNodeIds.size > 0 ||
					this.removedLayoutNodeIds.size > 0 ||
					hadSheetsDirty ||
					this.layoutSyncDeferred)
			) {
				if (hadSheetsDirty) {
					this.markMediaAncestorsDirty();
					if (!this.syncLayoutActive) {
						let requeued = 0;
						for (const nodeId of this.lastLayoutMetrics.keys()) {
							if (requeued >= MAX_SHEETS_DIRTY_REQUEUE_NO_SAB) break;
							this.dirtyLayoutNodeIds.add(nodeId);
							requeued++;
						}
					}
				}
				const hadDeferred = this.layoutSyncDeferred;
				this.layoutSyncDeferred = false;
				this.syncDirtyLayouts(
					this.dirtyLayoutNodeIds.size > 0 ||
						this.removedLayoutNodeIds.size > 0 ||
						this.priorityLayoutNodeIds.size > 0 ||
						hadSheetsDirty ||
						hadDeferred,
				);
			}
		} else if (
			!this.renderBlocked &&
			(this.priorityLayoutNodeIds.size > 0 ||
				this.dirtyLayoutNodeIds.size > 0 ||
				this.removedLayoutNodeIds.size > 0 ||
				this.layoutSyncDeferred) &&
			(this.geometryCache || this.onLayoutSync)
		) {
			const hadDeferred = this.layoutSyncDeferred;
			this.layoutSyncDeferred = false;
			this.syncDirtyLayouts(
				this.dirtyLayoutNodeIds.size > 0 ||
					this.removedLayoutNodeIds.size > 0 ||
					this.priorityLayoutNodeIds.size > 0 ||
					hadDeferred,
			);
		}

		if (this.cosmeticProceduralFilters.length > 0 && applied > 0) {
			this.scheduleCosmeticProcedural();
		}
		if (this.childViewports.size > 0) {
			for (const child of this.childViewports.values()) {
				applied += child.flush();
			}
		}
		return applied;
	}

	mountChildViewport(
		nodeId: number,
		options?: Partial<ViewportHostOptions>,
	): ViewportHost | null {
		if (this.disposed) return null;
		const existingChild = this.childViewports.get(nodeId);
		if (existingChild && !existingChild.isDisposed) {
			return existingChild;
		}
		const targetNode = this.getNode(nodeId) as HostDOMElementLike | undefined;
		if (!targetNode || targetNode.nodeType !== 1) {
			return null;
		}

		const childInstanceId =
			options?.instanceId ?? `${this.instanceId}-child-${nodeId}`;
		const container = this.hostDoc.createElement('div');
		container.setAttribute('data-stomp-child-viewport', childInstanceId);
		container.style.setProperty('box-sizing', 'border-box');

		const hostEl = container as unknown as HostElementLike;
		if (typeof hostEl.attachShadow !== 'function') {
			return null;
		}

		const isInertReplacement =
			this.inertNodeIds.has(nodeId) ||
			(targetNode as { tagName?: string }).tagName?.toLowerCase() ===
				'template';

		if (isInertReplacement) {
			const targetInlineStyle =
				targetNode.getAttribute?.('style') ?? targetNode.style?.cssText ?? '';
			const targetHasExplicitDisplay = /(?:^|;)\s*display\s*:/i.test(
				targetInlineStyle,
			);
			copyIframePresentationAttributes(targetNode, container);
			// Do not leave a synthetic inline `display: block` on the replacement
			// <div> when the source <iframe> had no inline `display`: <div> is
			// already block-level by UA default, and an inline `display: block`
			// overrides author stylesheet rules such as `#xsolla-iframe { display: none }`.
			if (!targetHasExplicitDisplay) {
				container.style.removeProperty('display');
			}
			const inlineStyleAfterCopy = (
				container.getAttribute?.('style') ??
				container.style.cssText ??
				''
			).toLowerCase();
			if (!/(?:^|;)\s*box-sizing\s*:/.test(inlineStyleAfterCopy)) {
				container.style.setProperty('box-sizing', 'border-box');
			}
			if (this.writeNodeIdAttr) {
				container.setAttribute(this.nodeIdAttr, String(nodeId));
			}
			if (targetNode.parentNode) {
				targetNode.parentNode.insertBefore(container, targetNode);
				targetNode.parentNode.removeChild(targetNode);
			}
			this.setNode(nodeId, container, true);
			this.inertNodeIds.delete(nodeId);
			this.dirtyLayoutNodeIds.add(nodeId);
			this.addObservedLayoutNodeId(nodeId);
			if (container.parentNode) {
				const parentId = this.findNodeId(container.parentNode);
				if (parentId > 0) {
					this.dirtyLayoutNodeIds.add(parentId);
					this.addObservedLayoutNodeId(parentId);
				}
			}
		} else {
			targetNode.appendChild(container);
		}

		const childOverflow = this.computeChildViewportOverflow(
			isInertReplacement ? container : targetNode,
		);
		if (childOverflow === 'hidden') {
			const inlineStyle = (
				container.getAttribute?.('style') ??
				container.style.cssText ??
				''
			).toLowerCase();
			if (!/(?:^|;)\s*overflow\s*:/.test(inlineStyle)) {
				container.style.setProperty('overflow', 'hidden');
			}
		}

		const childHost = new ViewportHost(hostEl, {
			baseUrl: this.baseUrl,
			resolveUrl: this.resolveUrl,
			loadAssetBlobUrl: this.loadAssetBlobUrl,
			ownsAssetBlobUrls: this.ownsAssetBlobUrls,
			syncLayoutActive: this.syncLayoutActive,
			hostDocument: this.hostDoc,
			scheduleFrame: this.scheduleFrame,
			cancelFrame: this.cancelFrame,
			namespaceCustomProps: this.namespaceCustomProps,
			scopeViewportUnits: this.scopeViewportUnits,
			rootOverflow: childOverflow,
			transparentCanvas: options?.transparentCanvas ?? true,
			...options,
			instanceId: childInstanceId,
		});

		this.childViewports.set(nodeId, childHost);
		this.childContainers.set(nodeId, container);
		if (
			isInertReplacement &&
			(this.geometryCache || this.onLayoutSync) &&
			this.dirtyLayoutNodeIds.size > 0
		) {
			this.syncDirtyLayouts();
		}
		return childHost;
	}

	setRootOverflow(overflow: string): void {
		if (this.disposed) return;
		this.rootEl.style.setProperty('overflow', overflow);
	}

	private computeChildViewportOverflow(el: HostDOMElementLike): string {
		const scrollingAttr = el.getAttribute?.('scrolling');
		let scrolling = '';
		if (scrollingAttr) {
			if (scrollingAttr === 'no') return 'hidden';
			if (scrollingAttr === 'yes' || scrollingAttr === 'auto') {
				scrolling = scrollingAttr;
			} else {
				scrolling = scrollingAttr.trim().toLowerCase();
				if (scrolling === 'no') return 'hidden';
			}
		}

		const readStyleProp = (prop: string): string => {
			const fromDecl = el.style?.getPropertyValue?.(prop);
			if (fromDecl) return fromDecl.trim().toLowerCase();
			const styleText = el.getAttribute?.('style') ?? el.style?.cssText;
			if (!styleText) return '';
			const raw = styleText.toLowerCase();
			if (!raw.includes(prop)) return '';
			const len = raw.length;
			const pLen = prop.length;
			const isWs = (idx: number): boolean => {
				const c = raw.charCodeAt(idx);
				return (
					c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(raw[idx]))
				);
			};
			let pos = 0;
			while (pos < len) {
				while (pos < len && isWs(pos)) pos++;
				if (pos + pLen < len && raw.startsWith(prop, pos)) {
					let i = pos + pLen;
					while (i < len && isWs(i)) i++;
					if (i < len && raw.charCodeAt(i) === 58) {
						i++;
						while (i < len && isWs(i)) i++;
						let semi = raw.indexOf(';', i);
						if (semi < 0) semi = len;
						let val = raw.slice(i, semi).trim();
						const vLen = val.length;
						if (
							vLen >= 10 &&
							val.charCodeAt(vLen - 10) === 33 &&
							val.slice(vLen - 10) === '!important'
						) {
							val = val.slice(0, vLen - 10).trim();
						}
						return val;
					}
				}
				const nextSemi = raw.indexOf(';', pos);
				if (nextSemi < 0) break;
				pos = nextSemi + 1;
			}
			return '';
		};

		const overflow = readStyleProp('overflow');
		if (overflow === 'hidden' || overflow === 'clip') return 'hidden';
		const overflowX = readStyleProp('overflow-x');
		const overflowY = readStyleProp('overflow-y');
		if (
			(overflowX === 'hidden' || overflowX === 'clip') &&
			(overflowY === 'hidden' || overflowY === 'clip')
		) {
			return 'hidden';
		}

		const visibility = readStyleProp('visibility');
		if (visibility === 'hidden' || visibility === 'collapse') return 'hidden';

		const display = readStyleProp('display');
		if (display === 'none') return 'hidden';

		const isZeroDim = (raw: string): boolean => {
			let s = 0;
			let e = raw.length;
			while (s < e && raw.charCodeAt(s) <= 32) s++;
			while (e > s && raw.charCodeAt(e - 1) <= 32) e--;
			if (s >= e || raw.charCodeAt(s) !== 48) return false;
			let i = s + 1;
			if (i === e) return true;
			if (raw.charCodeAt(i) === 46) {
				i++;
				if (i === e || raw.charCodeAt(i) !== 48) return false;
				while (i < e && raw.charCodeAt(i) === 48) i++;
				if (i === e) return true;
			}
			const rem = e - i;
			const c0 = raw.charCodeAt(i) | 32;
			if (rem === 1) return raw.charCodeAt(i) === 37;
			if (rem === 2) {
				const c1 = raw.charCodeAt(i + 1) | 32;
				return (
					(c0 === 112 && (c1 === 120 || c1 === 116 || c1 === 99)) ||
					(c0 === 101 && c1 === 109) ||
					(c0 === 118 && (c1 === 104 || c1 === 119)) ||
					(c0 === 105 && c1 === 110) ||
					(c0 === 99 && c1 === 109) ||
					(c0 === 109 && c1 === 109)
				);
			}
			if (rem === 3) {
				return (
					c0 === 114 &&
					(raw.charCodeAt(i + 1) | 32) === 101 &&
					(raw.charCodeAt(i + 2) | 32) === 109
				);
			}
			return false;
		};
		const styleHeight = readStyleProp('height');
		if (styleHeight) {
			if (isZeroDim(styleHeight)) return 'hidden';
		} else {
			const rawAttrHeight = el.getAttribute?.('height');
			if (rawAttrHeight && isZeroDim(rawAttrHeight)) {
				return 'hidden';
			}
		}
		const styleWidth = readStyleProp('width');
		if (styleWidth) {
			if (isZeroDim(styleWidth)) return 'hidden';
		} else {
			const rawAttrWidth = el.getAttribute?.('width');
			if (rawAttrWidth && isZeroDim(rawAttrWidth)) {
				return 'hidden';
			}
		}

		if (scrolling === 'yes') return 'scroll';
		return 'auto';
	}

	private syncChildViewportOverflow(
		nodeId: number,
		node: HostDOMElementLike,
	): void {
		const child = this.childViewports.get(nodeId);
		if (!child || child.isDisposed) return;
		const nextOverflow = this.computeChildViewportOverflow(node);
		child.setRootOverflow(nextOverflow);
	}

	unmountChildViewport(nodeId: number): void {
		const child = this.childViewports.get(nodeId);
		if (child) {
			child.dispose();
			this.childViewports.delete(nodeId);
		}
		const container = this.childContainers.get(nodeId);
		if (container) {
			if (container.parentNode && this.getNode(nodeId) !== container) {
				container.parentNode.removeChild(container);
			}
			this.childContainers.delete(nodeId);
		}
	}

	getChildViewport(nodeId: number): ViewportHost | undefined {
		return this.childViewports.get(nodeId);
	}

	/** Updates the base URL used to resolve subresource and CSS URLs. */
	setBaseUrl(url: string): void {
		if (!url || this.baseUrl === url) return;
		this.baseUrl = url;
		this.scopeCssOptions.baseUrl = url;
	}

	private bumpAttrGen(
		nodeId: number,
		attrLower: string,
	): {
		key: string;
		gen: number;
	} {
		const key = `${nodeId}:${attrLower}`;
		const gen = (this.attrResolveGen.get(key) ?? 0) + 1;
		this.attrResolveGen.set(key, gen);
		let keys = this.nodeAttrKeys.get(nodeId);
		if (!keys) {
			keys = new Set<string>();
			this.nodeAttrKeys.set(nodeId, keys);
		}
		keys.add(key);
		return { key, gen };
	}

	private cleanupRemovedNodeId(id: number): boolean {
		let removedShadowRootSheets = false;
		const removedNode = this.nodes.get(id);
		if (removedNode && this.pendingLazyImages.has(removedNode)) {
			this.pendingLazyImages.delete(removedNode);
			try {
				this.lazyImgObserver?.unobserve(removedNode as unknown as Element);
			} catch {
				// Ignore unobserve errors on detached/mock nodes.
			}
		}
		this.sourceMediaAttrs.delete(id);
		this.skippedSourceSrcsets.delete(id);
		this.pendingSourceSrcsets.delete(id);
		this.nodes.delete(id);
		this.recentUserValues.delete(id);
		this.collapsedNodeIds.delete(id);
		if (this.overflowPropagatedNodeId === id) {
			this.overflowPropagatedNodeId = null;
			this.rootOverflowDirty = true;
		}
		if (this.bgPropagatedNodeId === id) {
			this.bgPropagatedNodeId = null;
			this.rootBackgroundDirty = true;
		}
		if (id >= 0 && id < this.nodeArray.length) {
			this.nodeArray[id] = undefined;
			if (id === this.nodeArray.length - 1) {
				let end = this.nodeArray.length;
				while (end > 0 && this.nodeArray[end - 1] === undefined) {
					end--;
				}
				this.nodeArray.length = end;
			}
		}
		const keys = this.nodeAttrKeys.get(id);
		if (keys) {
			for (const key of keys) {
				this.attrResolveGen.delete(key);
			}
			this.nodeAttrKeys.delete(id);
		}
		this.rootRoles.delete(id);
		this.nodeTagNames.delete(id);
		this.sourceMediaAttrs.delete(id);
		this.inertNodeIds.delete(id);
		this.svgNodeIds.delete(id);
		this.svgHrefMirrorNodeIds.delete(id);
		this.mediaNodeIds.delete(id);
		this.canvasNodeIds.delete(id);
		this.nodeAttachedMs.delete(id);
		this.pendingMediaCommands.delete(id);
		this.pendingPlayMediaNodeIds.delete(id);
		this.autoplayMutedMediaNodeIds.delete(id);
		this.deferredUnmuteMediaNodeIds.delete(id);
		const unbind = this.boundMediaNodes.get(id);
		if (unbind) {
			unbind();
			this.boundMediaNodes.delete(id);
		}
		const imgUnbind = this.imageLoadCleanups.get(id);
		if (imgUnbind) {
			imgUnbind();
			this.imageLoadCleanups.delete(id);
		}
		this.detachInnerShadowListeners(id);
		this.transferredCanvases.delete(id);
		this.dirtyLayoutNodeIds.delete(id);
		this.priorityLayoutNodeIds.delete(id);
		this.deleteObservedLayoutNodeId(id);
		this.lastLayoutMetrics.delete(id);
		this.removedLayoutNodeIds.add(id);
		this.pendingAppends.delete(id);
		this.pendingChildParent.delete(id);
		this.pendingShadowSheetRescopes.delete(id);
		const nativeSr = this.nativeShadowRoots.get(id);
		if (nativeSr) {
			if (
				'adoptedStyleSheets' in nativeSr &&
				Array.isArray(nativeSr.adoptedStyleSheets)
			) {
				nativeSr.adoptedStyleSheets = [];
			}
			this.nativeShadowRoots.delete(id);
		}
		this.shadowRootNodeIds.delete(id);
		const srSheets = this.shadowRootSheets.get(id);
		if (srSheets) {
			for (const sid of srSheets.keys()) {
				this.sheetShadowRootIds.delete(sid);
				this.mediaDependentShadowSheets.delete(sid);
				if (this.sheetFontFaces.delete(sid)) {
					this.hostFontStylesDirty = true;
				}
				if (this.sheetProperties.delete(sid)) {
					this.hostPropertyStylesDirty = true;
				}
				this.sheetBaseUrls.delete(sid);
			}
			this.shadowRootSheets.delete(id);
			removedShadowRootSheets = true;
		}
		this.shadowRootStyleEls.delete(id);
		if (this.sheetShadowRootIds.size > 0) {
			for (const [sid, ownerSrId] of this.sheetShadowRootIds) {
				if (ownerSrId === id) {
					this.sheetShadowRootIds.delete(sid);
					this.mediaDependentShadowSheets.delete(sid);
					if (this.sheetFontFaces.delete(sid)) {
						this.hostFontStylesDirty = true;
					}
					if (this.sheetProperties.delete(sid)) {
						this.hostPropertyStylesDirty = true;
					}
					this.sheetBaseUrls.delete(sid);
					removedShadowRootSheets = true;
				}
			}
		}
		if (this.childViewports.has(id)) {
			this.unmountChildViewport(id);
		}
		return removedShadowRootSheets;
	}

	private disposeDetachedMediaEntry(id: number): void {
		const entry = this.detachedMediaNodes.get(id);
		if (!entry) return;
		this.detachedMediaNodes.delete(id);
		this.cleanupRemovedNodeId(id);
	}

	private parkDetachedMediaNode(
		id: number,
		el: HostDOMElementLike,
		msId: number,
	): void {
		if (this.detachedMediaNodes.has(id)) {
			this.detachedMediaNodes.delete(id);
		}
		if (this.detachedMediaNodes.size >= ViewportHost.MAX_DETACHED_MEDIA_NODES) {
			let drop = Math.max(1, ViewportHost.MAX_DETACHED_MEDIA_NODES >> 3);
			for (const oldestKey of this.detachedMediaNodes.keys()) {
				this.disposeDetachedMediaEntry(oldestKey);
				if (--drop === 0) break;
			}
		}
		this.detachedMediaNodes.set(id, { el, msId, at: Date.now() });
		this.nodes.delete(id);
		if (id >= 0 && id < this.nodeArray.length) {
			this.nodeArray[id] = undefined;
			if (id === this.nodeArray.length - 1) {
				let end = this.nodeArray.length;
				while (end > 0 && this.nodeArray[end - 1] === undefined) {
					end--;
				}
				this.nodeArray.length = end;
			}
		}
		this.dirtyLayoutNodeIds.delete(id);
		this.priorityLayoutNodeIds.delete(id);
		this.deleteObservedLayoutNodeId(id);
		this.lastLayoutMetrics.delete(id);
		this.removedLayoutNodeIds.add(id);
		this.pendingAppends.delete(id);
		this.pendingChildParent.delete(id);
	}

	private restoreDetachedMediaNode(
		nodeId: number,
	): HostDOMElementLike | undefined {
		const entry = this.detachedMediaNodes.get(nodeId);
		if (!entry) return undefined;
		this.detachedMediaNodes.delete(nodeId);
		const el = entry.el;
		this.setNode(nodeId, el, true);
		this.nodeAttachedMs.set(nodeId, entry.msId);
		this.mediaNodeIds.add(nodeId);
		if (!this.nodeTagNames.has(nodeId)) {
			const tag = (
				el as unknown as { tagName?: string }
			).tagName?.toLowerCase();
			if (tag) this.nodeTagNames.set(nodeId, tag);
		}
		this.bindMediaElementListeners(nodeId, el);
		return el;
	}

	private cleanupRemovedSubtree(
		rootId: number,
		rootNode: HostDOMNodeLike,
	): void {
		let removedShadowRootSheets = false;
		const stack: Array<{ node: HostDOMNodeLike; forcedId?: number }> = [
			{ node: rootNode, forcedId: rootId },
		];
		while (stack.length > 0) {
			const entry = stack.pop()!;
			const cur = entry.node;
			const id =
				entry.forcedId !== undefined
					? entry.forcedId
					: (this.nodeIds.get(cur) ?? this.textNodeIds.get(cur));
			if (id !== undefined && id > 0) {
				const attachedSrId = this.hostNodeShadowRootId.get(id);
				if (attachedSrId !== undefined) {
					this.hostNodeShadowRootId.delete(id);
					const attachedSr =
						(this.nativeShadowRoots.get(attachedSrId) as unknown as
							HostDOMNodeLike | undefined) ?? this.nodes.get(attachedSrId);
					if (attachedSr) {
						stack.push({ node: attachedSr, forcedId: attachedSrId });
					} else if (this.cleanupRemovedNodeId(attachedSrId)) {
						removedShadowRootSheets = true;
					}
				}
				const nativeSr = this.nativeShadowRoots.get(id);
				if (nativeSr && nativeSr !== (cur as unknown as HostShadowRootLike)) {
					const srChildren = (
						nativeSr as { childNodes?: ArrayLike<HostDOMNodeLike> }
					).childNodes;
					if (srChildren && srChildren.length > 0) {
						for (let i = srChildren.length - 1; i >= 0; i--) {
							stack.push({ node: srChildren[i] });
						}
					}
				}
			}
			const children =
				(cur as { childNodes?: ArrayLike<HostDOMNodeLike> }).childNodes ??
				(cur as { children?: ArrayLike<HostDOMNodeLike> }).children;
			if (children && children.length > 0) {
				for (let i = children.length - 1; i >= 0; i--) {
					stack.push({ node: children[i] });
				}
			}
			this.nodeIds.delete(cur);
			this.textNodeIds.delete(cur);
			if (id !== undefined && id > 0) {
				const activeMsId = this.nodeAttachedMs.get(id);
				const tag =
					this.nodeTagNames.get(id) ??
					(cur.nodeType === 1
						? (cur as unknown as { tagName?: string }).tagName?.toLowerCase()
						: undefined);
				if (activeMsId !== undefined && (tag === 'video' || tag === 'audio')) {
					this.parkDetachedMediaNode(id, cur as HostDOMElementLike, activeMsId);
				} else if (this.cleanupRemovedNodeId(id)) {
					removedShadowRootSheets = true;
				}
			}
		}
		if (removedShadowRootSheets) {
			this.syncHostFontStyles();
			this.syncHostPropertyStyles();
		}
	}

	private resolveAbsUrl(rawUrl: string): string {
		const rawLen = rawUrl.length;
		if (rawLen === 0) return '';
		const first = rawUrl.charCodeAt(0);
		const last = rawUrl.charCodeAt(rawLen - 1);
		const trimmed =
			first > 32 && first < 127 && last > 32 && last < 127
				? rawUrl
				: rawUrl.trim();
		const len = trimmed.length;
		if (len === 0) return '';
		const fast = fastRootRelativeUrl(trimmed, this.baseUrl);
		if (fast !== null) return fast;
		const schemeEnd = trimmed.startsWith('https://')
			? 8
			: trimmed.startsWith('http://')
				? 7
				: -1;
		if (schemeEnd !== -1) {
			let i = schemeEnd;
			let ok = false;
			while (i < len) {
				const c = trimmed.charCodeAt(i);
				if (c === 47) {
					ok = i > schemeEnd;
					break;
				}
				if (!(
					(c >= 97 && c <= 122) ||
					(c >= 48 && c <= 57) ||
					c === 46 ||
					c === 45
				)) {
					break;
				}
				i++;
			}
			if (ok && i < len) {
				let inPath = true;
				let validTail = true;
				for (let j = i; j < len; j++) {
					const c = trimmed.charCodeAt(j);
					if (
						c <= 32 ||
						c >= 127 ||
						c === 34 ||
						c === 60 ||
						c === 62 ||
						c === 92 ||
						c === 94 ||
						c === 96 ||
						c === 123 ||
						c === 124 ||
						c === 125
					) {
						validTail = false;
						break;
					}
					if (inPath) {
						if (c === 63 || c === 35) {
							inPath = false;
						} else if (
							c === 47 &&
							j + 1 < len &&
							trimmed.charCodeAt(j + 1) === 46
						) {
							const n2 = j + 2 < len ? trimmed.charCodeAt(j + 2) : 0;
							if (
								j + 2 === len ||
								n2 === 47 ||
								n2 === 63 ||
								n2 === 35 ||
								(n2 === 46 &&
									(j + 3 === len ||
										trimmed.charCodeAt(j + 3) === 47 ||
										trimmed.charCodeAt(j + 3) === 63 ||
										trimmed.charCodeAt(j + 3) === 35))
							) {
								validTail = false;
								break;
							}
						}
					}
				}
				if (validTail) return trimmed;
			}
		}
		try {
			return new URL(trimmed, this.baseUrl).href;
		} catch {
			return trimmed;
		}
	}

	private isBlobUrlFailed(absUrl: string): boolean {
		const failedAt = this.failedBlobUrls.get(absUrl);
		if (failedAt === undefined) return false;
		if (Date.now() - failedAt >= FAILED_BLOB_URL_TTL_MS) {
			this.failedBlobUrls.delete(absUrl);
			return false;
		}
		return true;
	}

	private markBlobUrlFailed(absUrl: string): void {
		if (this.failedBlobUrls.size >= MAX_RESOLVED_BLOB_URLS) {
			this.failedBlobUrls.clear();
			this.failedImageRetryCounts.clear();
		}
		this.failedBlobUrls.set(absUrl, Date.now());
	}

	private makeCssUrlResolver(
		pendingUrls?: Set<string>,
		baseUrlOverride?: string,
		isFont = false,
	): (rawUrl: string, base?: string) => string {
		const fallbackBase = baseUrlOverride || this.baseUrl;
		return (rawUrl: string, base?: string): string => {
			// fastCanonicalOrigin also accepts ws/wss; this branch is http/https only.
			const fastOrigin =
				rawUrl.length > 0 && rawUrl.charCodeAt(0) === 104
					? fastCanonicalOrigin(rawUrl)
					: null;
			if (fastOrigin !== null) {
				const restStart = fastOrigin.length;
				const hashIdx = rawUrl.indexOf('#', restStart);
				const end = hashIdx === -1 ? rawUrl.length : hashIdx;
				if (isSafeCssUrlTail(rawUrl, restStart, end)) {
					if (isFont && LEGACY_FONT_URL_RE.test(rawUrl)) {
						return 'data:,';
					}
					if (this.loadAssetBlobUrl) {
						const baseUrl = hashIdx === -1 ? rawUrl : rawUrl.slice(0, hashIdx);
						const cached = this.resolvedBlobUrls.get(baseUrl);
						if (cached) {
							return hashIdx === -1
								? cached
								: `${cached}${rawUrl.slice(hashIdx)}`;
						}
						if (!this.isBlobUrlFailed(baseUrl)) {
							pendingUrls?.add(baseUrl);
						}
						return 'data:,';
					}
					if (this.resolveUrl) {
						const mapped = this.resolveUrl(rawUrl, base || fallbackBase);
						return mapped && mapped !== 'about:invalid' ? mapped : 'data:,';
					}
					return 'data:,';
				}
			}
			let first = 0;
			while (first < rawUrl.length && rawUrl.charCodeAt(first) <= 32) {
				first++;
			}
			if (first === rawUrl.length) return rawUrl;
			const rawC0 = rawUrl.charCodeAt(first);
			if (rawC0 === 35) return rawUrl;
			const rawLower0 = rawC0 | 32;
			if (
				rawLower0 === 100 ||
				rawLower0 === 98 ||
				rawLower0 === 106 ||
				rawLower0 === 118
			) {
				const compactLower = stripAsciiControlAndSpace(
					first > 0 ? rawUrl.slice(first) : rawUrl,
				).toLowerCase();
				const cl0 = compactLower.charCodeAt(0);
				if (
					(cl0 === 100 && compactLower.startsWith('data:')) ||
					(cl0 === 98 && compactLower.startsWith('blob:'))
				) {
					return rawUrl;
				}
				if (
					(cl0 === 106 && compactLower.startsWith('javascript:')) ||
					(cl0 === 118 && compactLower.startsWith('vbscript:'))
				) {
					return 'data:,';
				}
			}
			const effectiveBase = base || fallbackBase;
			let abs = fastRootRelativeUrl(rawUrl, effectiveBase);
			if (abs === null) {
				abs = rawUrl;
				try {
					abs = new URL(rawUrl, effectiveBase).href;
				} catch {
					// Leave unparseable strings untouched.
				}
			}
			if (isFont && LEGACY_FONT_URL_RE.test(abs)) {
				return 'data:,';
			}
			if (isHttpOrHttps(abs)) {
				if (this.loadAssetBlobUrl) {
					const { baseUrl, hash } = splitUrlFragment(abs);
					const cached = this.resolvedBlobUrls.get(baseUrl);
					if (cached) return hash ? `${cached}${hash}` : cached;
					if (!this.isBlobUrlFailed(baseUrl)) {
						pendingUrls?.add(baseUrl);
					}
					return 'data:,';
				}
				if (this.resolveUrl) {
					const mapped = this.resolveUrl(abs, effectiveBase);
					return mapped && mapped !== 'about:invalid' ? mapped : 'data:,';
				}
				// Never leak raw cross-origin network URLs under host COEP.
				return 'data:,';
			}
			return abs;
		};
	}

	private fetchAssetBlobUrlDeduped(
		absUrl: string,
		highPriority = false,
	): Promise<string | null> {
		if (!this.loadAssetBlobUrl || this.disposed) return Promise.resolve(null);
		const cached = this.resolvedBlobUrls.get(absUrl);
		if (cached) return Promise.resolve(cached);
		if (this.isBlobUrlFailed(absUrl)) return Promise.resolve(null);
		let inflight = this.inflightBlobFetches.get(absUrl);
		if (!inflight) {
			const gen = this.blobCacheGen;
			inflight = this.loadAssetBlobUrl(absUrl, highPriority)
				.then((blobUrl) => {
					if (this.disposed || gen !== this.blobCacheGen) {
						if (
							blobUrl &&
							this.ownsAssetBlobUrls &&
							!this.borrowedBlobUrls.has(blobUrl)
						) {
							this.revokeBlobUrlSafe(blobUrl);
						}
						return null;
					}
					if (blobUrl) {
						this.setResolvedBlobUrl(absUrl, blobUrl, this.ownsAssetBlobUrls);
						return blobUrl;
					}
					this.markBlobUrlFailed(absUrl);
					return null;
				})
				.catch(() => {
					if (!this.disposed && gen === this.blobCacheGen) {
						this.markBlobUrlFailed(absUrl);
					}
					return null;
				})
				.finally(() => {
					if (this.inflightBlobFetches.get(absUrl) === inflight) {
						this.inflightBlobFetches.delete(absUrl);
					}
				});
			this.inflightBlobFetches.set(absUrl, inflight);
		}
		return inflight;
	}

	private async fetchCssAssetBlobs(
		urls: Set<string>,
		opts?: {
			highPriority?: boolean;
			onAssetResolved?: () => void;
		},
	): Promise<boolean> {
		if (!this.loadAssetBlobUrl || urls.size === 0 || this.disposed)
			return false;
		let changed = false;
		const highPriority = opts?.highPriority === true;
		const onAssetResolved = opts?.onAssetResolved;
		await Promise.all(
			Array.from(urls, async (absUrl) => {
				if (this.resolvedBlobUrls.has(absUrl)) {
					changed = true;
					onAssetResolved?.();
					return;
				}
				const blobUrl = await this.fetchAssetBlobUrlDeduped(
					absUrl,
					highPriority,
				);
				if (this.disposed) return;
				if (blobUrl) {
					changed = true;
					onAssetResolved?.();
				}
			}),
		);
		return changed;
	}

	private scheduleSheetRescope(sheetId: number): void {
		if (this.disposed || !this.rawSheets.has(sheetId)) return;
		this.pendingSheetRescopes.add(sheetId);
		if (this.pendingRescopeFrameId === null) {
			this.pendingRescopeFrameId = this.scheduleFrame(
				this.onScheduledRescopeFrame,
			);
		}
	}

	private rescopeOtherSheetsForSharedMaps(
		excludeSheetId: number,
		addedFonts?: string[],
		addedKeyframes?: string[],
	): void {
		if (this.disposed) return;
		let filterFonts: string[] | null = null;
		if (addedFonts && addedFonts.length > 0) {
			const len = addedFonts.length;
			filterFonts = new Array<string>(len);
			for (let i = 0; i < len; i++) {
				filterFonts[i] = addedFonts[i].toLowerCase();
			}
		}
		const filterKeyframes =
			addedKeyframes && addedKeyframes.length > 0 ? addedKeyframes : null;
		const hasFilter = Boolean(filterFonts || filterKeyframes);
		for (const [existingId, rawCss] of this.rawSheets) {
			if (existingId === excludeSheetId) continue;
			if (this.pendingSheetRescopes.has(existingId)) continue;
			if (hasFilter) {
				let matched = false;
				if (filterKeyframes) {
					for (let i = 0; i < filterKeyframes.length; i++) {
						if (rawCss.includes(filterKeyframes[i])) {
							matched = true;
							break;
						}
					}
				}
				if (!matched && filterFonts) {
					const lowerCss = rawCss.toLowerCase();
					for (let i = 0; i < filterFonts.length; i++) {
						if (lowerCss.includes(filterFonts[i])) {
							matched = true;
							break;
						}
					}
				}
				if (!matched) continue;
			}
			this.scheduleSheetRescope(existingId);
		}
	}

	private disconnectLazyImgObserver(): void {
		if (this.lazyImgObserver) {
			try {
				this.lazyImgObserver.disconnect();
			} catch {
				// Ignore disconnect errors on mock observers.
			}
			this.lazyImgObserver = null;
		}
		this.pendingLazyImages.clear();
	}

	private scheduleShadowSheetRescope(srNodeId: number, sheetId: number): void {
		if (this.disposed || !this.nativeShadowRoots.has(srNodeId)) return;
		let set = this.pendingShadowSheetRescopes.get(srNodeId);
		if (!set) {
			set = new Set();
			this.pendingShadowSheetRescopes.set(srNodeId, set);
		}
		set.add(sheetId);
		if (this.pendingRescopeFrameId === null) {
			this.pendingRescopeFrameId = this.scheduleFrame(
				this.onScheduledRescopeFrame,
			);
		}
	}

	private isRecentInteraction(): boolean {
		return (
			this.lastInteractionAtMs > 0 &&
			Date.now() - this.lastInteractionAtMs < 2000
		);
	}

	private shouldDeferLazyImage(node: HostDOMElementLike): boolean {
		if (!isLazyLoadingAttr(node.getAttribute?.('loading'))) {
			return false;
		}
		// When IntersectionObserver is available, always defer to lazyImgObserver
		// (rootMargin: '200px 0px') instead of calling getBoundingClientRect()
		// synchronously inside DOM mutation batch application, which would force
		// synchronous layout reflows interleaved with DOM writes.
		if (typeof IntersectionObserver === 'function') {
			return true;
		}
		// Defer detached lazy images until connected and observed by lazyImgObserver.
		if (!node.parentNode) return true;
		if ((node as { isConnected?: boolean }).isConnected === false) return true;
		try {
			if (
				typeof node.getBoundingClientRect === 'function' &&
				typeof this.rootEl.getBoundingClientRect === 'function'
			) {
				const elRect = node.getBoundingClientRect() as {
					x?: number;
					y?: number;
					top?: number;
					bottom?: number;
					width: number;
					height: number;
				};
				const rootRect = this.rootEl.getBoundingClientRect() as {
					x?: number;
					y?: number;
					top?: number;
					width: number;
					height: number;
				};
				const elTop = elRect.top ?? elRect.y ?? 0;
				const elBottom = elRect.bottom ?? elTop + elRect.height;
				const rootTop = rootRect.top ?? rootRect.y ?? 0;
				const vpH =
					this.lastReportedViewportH ||
					this.mediaEnv?.height ||
					(rootRect.height > 0 ? rootRect.height : 720);
				if (
					elRect.width > 0 ||
					elRect.height > 0 ||
					elTop !== 0 ||
					elBottom !== 0
				) {
					return elTop > rootTop + vpH + 200;
				}
			}
		} catch {
			// Defer until layout can be measured and observed.
		}
		return true;
	}

	private scheduleLazyImageFetch(
		node: HostDOMElementLike,
		attrKey: string,
		startFetch: () => void,
	): void {
		let attrMap = this.pendingLazyImages.get(node);
		if (!attrMap) {
			attrMap = new Map();
			this.pendingLazyImages.set(node, attrMap);
		}
		if (typeof IntersectionObserver !== 'function') {
			attrMap.set(attrKey, startFetch);
			return;
		}
		if (!this.lazyImgObserver) {
			try {
				this.lazyImgObserver = new IntersectionObserver(
					(entries) => {
						if (this.disposed) return;
						for (let i = 0; i < entries.length; i++) {
							const entry = entries[i];
							if (!entry.isIntersecting) continue;
							const target = entry.target;
							const callbacks = this.pendingLazyImages.get(target);
							if (!callbacks) continue;
							this.pendingLazyImages.delete(target);
							try {
								this.lazyImgObserver?.unobserve(target);
							} catch {
								// Ignore unobserve errors.
							}
							for (const cb of callbacks.values()) {
								cb();
							}
						}
					},
					{
						root:
							this.rootEl &&
							(this.rootEl as { nodeType?: number }).nodeType === 1
								? (this.rootEl as unknown as Element)
								: null,
						rootMargin: '200px 0px',
					},
				);
			} catch {
				attrMap.set(attrKey, startFetch);
				return;
			}
		}
		attrMap.set(attrKey, startFetch);
		try {
			this.lazyImgObserver.observe(node as unknown as Element);
		} catch {
			attrMap.delete(attrKey);
			if (attrMap.size === 0) {
				this.pendingLazyImages.delete(node);
			}
			startFetch();
		}
	}

	private flushPendingSourceSrcsets(): void {
		const entries = this.pendingSourceSrcsets;
		const size = entries.size;
		if (size === 0) return;
		if (size === 1) {
			const first = entries.entries().next().value!;
			entries.clear();
			const nodeId = first[0];
			const entry = first[1];
			if (this.disposed || this.getNode(nodeId) !== entry.node) return;
			const resolved = this.applySrcsetAttr(
				nodeId,
				entry.node,
				'source',
				entry.attrLower,
				entry.outName,
				entry.rawValue,
				this.inertNodeIds.has(nodeId),
			);
			if (resolved !== null && resolved !== 'about:invalid') {
				entry.node.setAttribute(entry.outName, resolved);
				this.maybeQueueMediaAncestorsForAttr(entry.node, entry.attrLower);
				this.maybeFlushPopupLayout(nodeId, entry.node, entry.attrLower);
			}
			return;
		}
		const batch = entries;
		this.pendingSourceSrcsets = this.pendingSourceSrcsetsSpare;
		this.pendingSourceSrcsetsSpare = batch;
		for (const item of batch) {
			const nodeId = item[0];
			const entry = item[1];
			if (this.disposed || this.getNode(nodeId) !== entry.node) continue;
			const resolved = this.applySrcsetAttr(
				nodeId,
				entry.node,
				'source',
				entry.attrLower,
				entry.outName,
				entry.rawValue,
				this.inertNodeIds.has(nodeId),
			);
			if (resolved !== null && resolved !== 'about:invalid') {
				entry.node.setAttribute(entry.outName, resolved);
				this.maybeQueueMediaAncestorsForAttr(entry.node, entry.attrLower);
				this.maybeFlushPopupLayout(nodeId, entry.node, entry.attrLower);
			}
		}
		batch.clear();
	}

	private flushSkippedSourceSrcset(
		nodeId: number,
		el: HostDOMElementLike,
	): void {
		const skipped = this.skippedSourceSrcsets.get(nodeId);
		if (!skipped) return;
		this.skippedSourceSrcsets.delete(nodeId);
		const attrLower = skipped.attrName.toLowerCase();
		const resolved = this.applySrcsetAttr(
			nodeId,
			el,
			'source',
			attrLower,
			skipped.attrName,
			skipped.rawValue,
			this.inertNodeIds.has(nodeId),
		);
		if (resolved !== null && resolved !== 'about:invalid') {
			el.setAttribute(skipped.attrName, resolved);
			this.maybeQueueMediaAncestorsForAttr(el, attrLower);
			this.maybeFlushPopupLayout(nodeId, el, attrLower);
		}
	}

	private applySrcsetAttr(
		nodeId: number,
		node: HostDOMElementLike,
		nodeTag: string | undefined,
		attrLower: string,
		outName: string,
		rawValue: string,
		isInertNode: boolean,
	): string | null {
		if (!isSafeSrcsetAttrValue(rawValue)) return null;
		if (isInertNode && !this.resolveUrl) return null;
		if (!rawValue.trim()) return '';
		if (nodeTag === 'source') {
			const rawMedia = this.sourceMediaAttrs.get(nodeId);
			if (
				rawMedia &&
				this.mediaEnv &&
				!evaluateMediaQuery(rawMedia, this.mediaEnv)
			) {
				this.skippedSourceSrcsets.set(nodeId, { attrName: outName, rawValue });
				return null;
			}
			const mediaAttr = (node.getAttribute?.('media') ?? '')
				.trim()
				.toLowerCase();
			if (mediaAttr === 'not all') {
				this.skippedSourceSrcsets.set(nodeId, { attrName: outName, rawValue });
				return null;
			}
		}
		const parsed = parseSrcsetCandidates(rawValue);
		const pLen = parsed.length;
		const candidates: ResolvedSrcsetCandidate[] = new Array(pLen);
		for (let i = 0; i < pLen; i++) {
			const { rawToken, desc } = parsed[i];
			candidates[i] = {
				rawToken,
				absUrl: this.resolveAbsUrl(rawToken),
				desc,
			};
		}
		if (this.loadAssetBlobUrl) {
			const dpr = this.mediaEnv?.dpr ?? this.lastReportedViewportDpr ?? 1;
			let targetWidth =
				this.mediaEnv?.width ?? this.lastReportedViewportW ?? 1280;
			const widthAttr = Number.parseFloat(node.getAttribute?.('width') ?? '');
			if (Number.isFinite(widthAttr) && widthAttr > 0) {
				targetWidth = widthAttr;
			} else {
				const cachedWidth = this.lastLayoutMetrics.get(nodeId)?.width ?? 0;
				if (cachedWidth > 0) {
					targetWidth = cachedWidth;
				}
			}
			const best = selectBestSrcsetCandidate(candidates, dpr, targetWidth);
			if (!best) return null;
			const isInline =
				!best.absUrl.startsWith('https://') &&
				!best.absUrl.startsWith('http://');
			if (isInline) {
				return `${best.absUrl}${best.desc}`;
			}
			const cached = this.resolvedBlobUrls.get(best.absUrl);
			if (cached) {
				return `${cached}${best.desc}`;
			}
			const { key, gen } = this.bumpAttrGen(nodeId, attrLower);
			const startFetch = () => {
				if (
					this.disposed ||
					this.attrResolveGen.get(key) !== gen ||
					this.getNode(nodeId) !== node
				) {
					return;
				}
				const isHighPrioritySrcset =
					(nodeTag === 'img' || nodeTag === 'source') &&
					!isLazyLoadingAttr(node.getAttribute?.('loading')) &&
					(this.inflightBlobFetches.size <
						resolveMaxHighPriorityImageFetches() ||
						this.isRecentInteraction());
				void this.fetchAssetBlobUrlDeduped(
					best.absUrl,
					isHighPrioritySrcset,
				).then((blobUrl) => {
					if (
						!blobUrl ||
						this.disposed ||
						this.attrResolveGen.get(key) !== gen ||
						this.getNode(nodeId) !== node
					) {
						return;
					}
					this.setResolvedBlobUrl(best.absUrl, blobUrl);
					node.setAttribute(outName, `${blobUrl}${best.desc}`);
					if (nodeTag === 'img') {
						this.bindHostImageLoadListeners(nodeId, node, best.absUrl);
					}
				});
			};
			if (nodeTag === 'img' && this.shouldDeferLazyImage(node)) {
				this.scheduleLazyImageFetch(node, attrLower, startFetch);
			} else {
				startFetch();
			}
			return null;
		}
		if (this.resolveUrl) {
			let out = '';
			for (let i = 0; i < candidates.length; i++) {
				const c = candidates[i];
				const next = this.resolveUrl(c.rawToken, this.baseUrl);
				if (!next || next === 'about:invalid' || !isSafeUrlAttrValue(next)) {
					continue;
				}
				if (out) out += ', ';
				out += next + c.desc;
			}
			return out || null;
		}
		let out = '';
		for (let i = 0; i < candidates.length; i++) {
			const c = candidates[i];
			if (isHttpOrHttps(c.absUrl)) {
				continue;
			}
			if (out) out += ', ';
			out += c.absUrl + c.desc;
		}
		return out || null;
	}

	private applyShadowRootSheet(
		srNodeId: number,
		sheetId: number,
		cssText: string,
		remainingPasses = 1,
		deferHostSync = false,
	): void {
		const nativeSr = this.nativeShadowRoots.get(srNodeId);
		if (!nativeSr) return;
		let srStyleMap = this.shadowRootStyleEls.get(srNodeId);
		if (!srStyleMap) {
			srStyleMap = new Map();
			this.shadowRootStyleEls.set(srNodeId, srStyleMap);
		}
		let styleEl = srStyleMap.get(sheetId);
		if (!styleEl) {
			styleEl = this.hostDoc.createElement('style');
			styleEl.setAttribute('data-vdom-sr-sheet', String(sheetId));
			try {
				nativeSr.appendChild(styleEl);
			} catch {
				return;
			}
			srStyleMap.set(sheetId, styleEl);
		}
		const effectiveBase = this.sheetBaseUrls.get(sheetId) ?? this.baseUrl;
		const cacheKey = `${effectiveBase}\0${cssText}`;
		let scoped = this.shadowSheetScopeCache.get(cacheKey);
		let pending: Set<string> | undefined;
		let fontPending: Set<string> | undefined;
		if (!scoped) {
			pending = this.loadAssetBlobUrl ? new Set<string>() : undefined;
			fontPending = this.loadAssetBlobUrl ? new Set<string>() : undefined;
			const resolver =
				this.loadAssetBlobUrl || !this.resolveUrl
					? this.makeCssUrlResolver(pending, effectiveBase)
					: this.resolveUrl;
			const fontResolver =
				this.loadAssetBlobUrl || !this.resolveUrl
					? this.makeCssUrlResolver(fontPending, effectiveBase, true)
					: this.resolveUrl;
			scoped = scopeCSS(cssText, {
				...this.scopeCssOptions,
				shadowRootMode: true,
				baseUrl: effectiveBase,
				resolveUrl: resolver,
				resolveFontUrl: fontResolver,
			});
			if (
				(!pending || pending.size === 0) &&
				(!fontPending || fontPending.size === 0)
			) {
				if (this.shadowSheetScopeCache.size >= 256) {
					let removed = 0;
					for (const oldest of this.shadowSheetScopeCache.keys()) {
						this.shadowSheetScopeCache.delete(oldest);
						if (++removed >= 32) break;
					}
				}
				this.shadowSheetScopeCache.set(cacheKey, scoped);
			}
		}
		if (scoped.hasMediaRules) {
			this.mediaDependentShadowSheets.add(sheetId);
		} else {
			this.mediaDependentShadowSheets.delete(sheetId);
		}
		if (styleEl.textContent !== scoped.css) {
			styleEl.textContent = scoped.css;
		}

		const hoistableFonts = scoped.fontFacesCss
			? filterHoistableFontFaces(
					scoped.fontFacesCss,
					Boolean(this.loadAssetBlobUrl),
				)
			: '';
		const prevFonts = this.sheetFontFaces.get(sheetId);
		let fontsChanged = false;
		if (hoistableFonts) {
			if (prevFonts !== hoistableFonts) {
				this.sheetFontFaces.set(sheetId, hoistableFonts);
				fontsChanged = true;
			}
		} else if (!fontPending || fontPending.size === 0) {
			if (prevFonts !== undefined) {
				this.sheetFontFaces.delete(sheetId);
				fontsChanged = true;
			}
		}
		const prevProps = this.sheetProperties.get(sheetId);
		let propsChanged = false;
		if (scoped.propertiesCss) {
			if (prevProps !== scoped.propertiesCss) {
				this.sheetProperties.set(sheetId, scoped.propertiesCss);
				propsChanged = true;
			}
		} else if (prevProps !== undefined) {
			this.sheetProperties.delete(sheetId);
			propsChanged = true;
		}
		if (fontsChanged) {
			this.hostFontStylesDirty = true;
		}
		if (propsChanged) {
			this.hostPropertyStylesDirty = true;
		}
		if (!deferHostSync && (fontsChanged || propsChanged)) {
			this.scheduleFlush();
		}

		const hasPending =
			(pending !== undefined && pending.size > 0) ||
			(fontPending !== undefined && fontPending.size > 0);
		if (remainingPasses > 0 && hasPending) {
			let allPending: Set<string>;
			if (fontPending && fontPending.size > 0) {
				if (pending && pending.size > 0) {
					allPending = new Set<string>(fontPending);
					for (const u of pending) allPending.add(u);
				} else {
					allPending = fontPending;
				}
			} else {
				allPending = pending!;
			}
			void this.fetchCssAssetBlobs(allPending, {
				highPriority: true,
				onAssetResolved: () =>
					this.scheduleShadowSheetRescope(srNodeId, sheetId),
			}).then((changed) => {
				if (changed && !this.disposed) {
					const latestCss = this.shadowRootSheets.get(srNodeId)?.get(sheetId);
					if (latestCss !== undefined && this.nativeShadowRoots.has(srNodeId)) {
						this.scheduleShadowSheetRescope(srNodeId, sheetId);
					}
				}
			});
		}
	}

	private rescopeSheet(
		sheetId: number,
		remainingPasses = 1,
		deferHostSync = false,
	): void {
		if (this.disposed) return;
		if (
			this.pendingSheetRescopes.delete(sheetId) &&
			this.pendingSheetRescopes.size === 0 &&
			this.pendingRescopeFrameId !== null
		) {
			this.cancelFrame(this.pendingRescopeFrameId);
			this.pendingRescopeFrameId = null;
		}
		const rawCss = this.rawSheets.get(sheetId);
		if (rawCss === undefined) return;
		const sheetBaseUrl = this.sheetBaseUrls.get(sheetId) ?? this.baseUrl;
		const pending = new Set<string>();
		const fontPending = new Set<string>();
		const scoped = scopeCSS(rawCss, {
			...this.scopeCssOptions,
			baseUrl: sheetBaseUrl,
			resolveUrl: this.makeCssUrlResolver(pending, sheetBaseUrl),
			resolveFontUrl: this.makeCssUrlResolver(fontPending, sheetBaseUrl, true),
		});
		this.sheets.set(sheetId, scoped.css);
		if (scoped.hasMediaRules) {
			this.mediaDependentSheetIds.add(sheetId);
		} else {
			this.mediaDependentSheetIds.delete(sheetId);
		}
		const hoistableFonts = scoped.fontFacesCss
			? filterHoistableFontFaces(
					scoped.fontFacesCss,
					Boolean(this.loadAssetBlobUrl),
				)
			: '';
		const prevFonts = this.sheetFontFaces.get(sheetId);
		if (hoistableFonts) {
			if (prevFonts !== hoistableFonts) {
				this.sheetFontFaces.set(sheetId, hoistableFonts);
				this.hostFontStylesDirty = true;
			}
		} else if (!fontPending || fontPending.size === 0) {
			if (prevFonts !== undefined) {
				this.sheetFontFaces.delete(sheetId);
				this.hostFontStylesDirty = true;
			}
		}
		const prevProps = this.sheetProperties.get(sheetId);
		if (scoped.propertiesCss) {
			if (prevProps !== scoped.propertiesCss) {
				this.sheetProperties.set(sheetId, scoped.propertiesCss);
				this.hostPropertyStylesDirty = true;
			}
		} else if (prevProps !== undefined) {
			this.sheetProperties.delete(sheetId);
			this.hostPropertyStylesDirty = true;
		}
		this.dirtySheetIds.add(sheetId);
		this.sheetsDirty = true;
		if (!deferHostSync) {
			this.syncHostFontStyles();
			this.syncHostPropertyStyles();
			this.scheduleFlush();
		}
		if (remainingPasses > 0 && (fontPending.size > 0 || pending.size > 0)) {
			const allPending = new Set<string>(fontPending);
			for (const url of pending) allPending.add(url);
			void this.fetchCssAssetBlobs(allPending, {
				highPriority: true,
				onAssetResolved: () => this.scheduleSheetRescope(sheetId),
			}).then((changed) => {
				if (
					changed &&
					!this.disposed &&
					this.rawSheets.has(sheetId) &&
					!this.pendingSheetRescopes.has(sheetId)
				) {
					this.scheduleSheetRescope(sheetId);
				}
			});
		}
	}

	private isHostOwnedBlobUrl(rawUrl: string): boolean {
		for (const v of this.mediaSourceBlobUrls.values()) {
			if (v === rawUrl) return true;
		}
		for (const v of this.resolvedBlobUrls.values()) {
			if (v === rawUrl) return true;
		}
		if (this.borrowedBlobUrls.has(rawUrl)) return true;
		if (
			typeof location !== 'undefined' &&
			location.origin &&
			location.origin !== 'null' &&
			rawUrl.startsWith(`blob:${location.origin}/`)
		) {
			return true;
		}
		return false;
	}

	private bindHostImageLoadListeners(
		nodeId: number,
		node: HostDOMElementLike,
		fallbackSrc: string,
	): void {
		if (!this.onImageLoadState || this.disposed) return;
		const prevCleanup = this.imageLoadCleanups.get(nodeId);
		if (prevCleanup) {
			prevCleanup();
			this.imageLoadCleanups.delete(nodeId);
		}
		const imgEl = node as HostDOMElementLike & {
			complete?: boolean;
			naturalWidth?: number;
			naturalHeight?: number;
			currentSrc?: string;
			addEventListener?: (
				type: string,
				fn: () => void,
				opts?: { once?: boolean },
			) => void;
			removeEventListener?: (type: string, fn: () => void) => void;
		};
		const emitState = (loaded: boolean): void => {
			if (this.disposed || this.getNode(nodeId) !== node) return;
			const naturalWidth =
				typeof imgEl.naturalWidth === 'number' &&
				Number.isFinite(imgEl.naturalWidth)
					? imgEl.naturalWidth
					: 0;
			const naturalHeight =
				typeof imgEl.naturalHeight === 'number' &&
				Number.isFinite(imgEl.naturalHeight)
					? imgEl.naturalHeight
					: 0;
			const src =
				fallbackSrc || imgEl.currentSrc || imgEl.getAttribute?.('src') || '';
			this.onImageLoadState?.({
				nodeId,
				loaded,
				naturalWidth,
				naturalHeight,
				src,
			});
		};
		if (
			imgEl.complete &&
			typeof imgEl.naturalWidth === 'number' &&
			imgEl.naturalWidth > 0
		) {
			emitState(true);
			return;
		}
		if (typeof imgEl.addEventListener !== 'function') return;
		let done = false;
		const cleanup = (): void => {
			if (done) return;
			done = true;
			imgEl.removeEventListener?.('load', onLoad);
			imgEl.removeEventListener?.('error', onError);
			if (this.imageLoadCleanups.get(nodeId) === cleanup) {
				this.imageLoadCleanups.delete(nodeId);
			}
		};
		const onLoad = (): void => {
			cleanup();
			emitState(true);
		};
		const onError = (): void => {
			cleanup();
			emitState(false);
		};
		imgEl.addEventListener('load', onLoad, { once: true });
		imgEl.addEventListener('error', onError, { once: true });
		this.imageLoadCleanups.set(nodeId, cleanup);
	}

	private attachInnerShadowListeners(
		srId: number,
		nativeSr: HostShadowRootLike,
	): void {
		this.detachInnerShadowListeners(srId);
		const cleanups: Array<() => void> = [];
		for (const type of NON_COMPOSED_INNER_SHADOW_EVENTS) {
			const fn = (ev: any): void => {
				if (this.disposed) return;
				if (ev && typeof ev === 'object') {
					let seen = this.handledInnerShadowEvents.get(ev);
					if (seen?.has(type)) return;
					if (!seen) {
						seen = new Set();
						this.handledInnerShadowEvents.set(ev, seen);
					}
					seen.add(type);
				}
				this.handleShadowEvent(type, ev);
			};
			const opts: boolean | AddEventListenerOptions =
				type === 'scroll' ? { capture: true, passive: true } : true;
			try {
				nativeSr.addEventListener(type, fn, opts);
				cleanups.push(() => {
					try {
						nativeSr.removeEventListener(type, fn, true);
					} catch {
						// Ignore listener teardown errors on mock shadow roots.
					}
				});
			} catch {
				// Ignore listener attach errors on mock shadow roots.
			}
		}
		if (cleanups.length > 0) {
			this.innerShadowCleanups.set(srId, cleanups);
		}
	}

	private detachInnerShadowListeners(srId: number): void {
		const cleanups = this.innerShadowCleanups.get(srId);
		if (!cleanups) return;
		this.innerShadowCleanups.delete(srId);
		for (let i = 0; i < cleanups.length; i++) {
			cleanups[i]();
		}
	}

	private isShadowIncludingDescendant(
		ancestor: unknown,
		node: unknown,
	): boolean {
		let cur: any = node;
		let steps = 0;
		while (cur && steps < 256) {
			if (cur === ancestor) return true;
			cur = cur.parentNode ?? cur.host ?? null;
			steps++;
		}
		return false;
	}

	private getDeepShadowActiveElement(): any {
		let active: any =
			(this.shadowRoot as unknown as { activeElement?: any })?.activeElement ??
			null;
		let depth = 0;
		while (
			active &&
			active.shadowRoot &&
			active.shadowRoot.activeElement &&
			depth < 16
		) {
			active = active.shadowRoot.activeElement;
			depth++;
		}
		return active;
	}

	private resolveOffsetParentNodeId(
		el: unknown,
		isHtmlRoot: boolean,
	): number | null {
		if (isHtmlRoot) return null;
		const op = (el as { offsetParent?: unknown } | null)?.offsetParent ?? null;
		if (!op) return null;
		if (op === this.rootEl) {
			for (const [id, role] of this.rootRoles) {
				if (role === this.bodyClass) return id;
			}
			return 0;
		}
		const opId = this.findNodeId(op);
		return opId >= 0 ? opId : null;
	}

	private setSvgHrefAttr(
		nodeId: number,
		node: HostDOMElementLike,
		attrLower: string,
		value: string,
	): void {
		const mirror = this.svgHrefMirrorNodeIds.has(nodeId);
		if (attrLower === 'xlink:href') {
			if (typeof node.setAttributeNS === 'function') {
				node.setAttributeNS(XLINK_NAMESPACE, 'xlink:href', value);
			} else {
				node.setAttribute('xlink:href', value);
			}
			if (mirror) {
				node.setAttribute('href', value);
			}
			return;
		}
		node.setAttribute('href', value);
		if (mirror) {
			if (typeof node.setAttributeNS === 'function') {
				node.setAttributeNS(XLINK_NAMESPACE, 'xlink:href', value);
			} else {
				node.setAttribute('xlink:href', value);
			}
		}
	}

	private getHostFontFaceSet(): {
		add?: (ff: FontFace) => unknown;
		delete?: (ff: FontFace) => unknown;
	} | null {
		const fonts =
			(
				this.hostDoc as unknown as {
					fonts?: {
						add?: (ff: FontFace) => unknown;
						delete?: (ff: FontFace) => unknown;
					};
				}
			).fonts ??
			(typeof document !== 'undefined'
				? (
						document as unknown as {
							fonts?: {
								add?: (ff: FontFace) => unknown;
								delete?: (ff: FontFace) => unknown;
							};
						}
					).fonts
				: undefined);
		return fonts ?? null;
	}

	private clearHostFontFaces(): void {
		if (this.hostFontFaces.size === 0 && this.supersededFontFaces.size === 0) {
			return;
		}
		const fonts = this.getHostFontFaceSet();
		if (fonts && typeof fonts.delete === 'function') {
			for (const entry of this.hostFontFaces.values()) {
				try {
					fonts.delete(entry.ff);
				} catch {
					// Ignore FontFaceSet cleanup errors.
				}
			}
			for (const ff of this.supersededFontFaces) {
				try {
					fonts.delete(ff);
				} catch {
					// Ignore FontFaceSet cleanup errors.
				}
			}
		}
		this.hostFontFaces.clear();
		this.supersededFontFaces.clear();
	}

	private syncHostFontFaces(combinedCss: string): void {
		if (typeof FontFace !== 'function') return;
		const fonts = this.getHostFontFaceSet();
		if (!fonts || typeof fonts.add !== 'function') return;
		const parsed = parseHoistedFontFaceRules(combinedCss);
		const activeKeys = new Set<string>();
		const pendingReplacementsByDescKey = new Map<string, Promise<unknown>>();
		for (let i = 0; i < parsed.length; i++) {
			const entry = parsed[i];
			if (
				this.loadAssetBlobUrl &&
				UNRESOLVED_FONT_HTTP_URL_RE.test(entry.src)
			) {
				continue;
			}
			activeKeys.add(entry.key);
			if (this.hostFontFaces.has(entry.key)) continue;
			try {
				const ff = new FontFace(entry.family, entry.src, entry.descriptors);
				fonts.add(ff);
				this.hostFontFaces.set(entry.key, { ff, descKey: entry.descKey });
				if (typeof ff.load === 'function') {
					const loadPromise = ff.load().catch(() => {});
					pendingReplacementsByDescKey.set(entry.descKey, loadPromise);
					void loadPromise;
				}
			} catch {
				// Ignore invalid FontFace descriptors; <style data-stomp-fonts> remains as fallback.
			}
		}
		for (const [key, entry] of this.hostFontFaces.entries()) {
			if (!activeKeys.has(key)) {
				this.hostFontFaces.delete(key);
				const waitLoad = pendingReplacementsByDescKey.get(entry.descKey);
				if (waitLoad && !this.disposed) {
					this.supersededFontFaces.add(entry.ff);
					const dropSuperseded = () => {
						this.supersededFontFaces.delete(entry.ff);
						if (typeof fonts.delete === 'function') {
							try {
								fonts.delete(entry.ff);
							} catch {
								// Ignore FontFaceSet delete errors.
							}
						}
					};
					waitLoad.then(dropSuperseded, dropSuperseded);
				} else if (typeof fonts.delete === 'function') {
					try {
						fonts.delete(entry.ff);
					} catch {
						// Ignore FontFaceSet delete errors.
					}
				}
			}
		}
	}

	private removeHostFontStyleEl(): void {
		this.lastHostFontCss = '';
		this.clearHostFontFaces();
		if (this.hostFontStyleEl) {
			this.hostFontStyleEl.textContent = '';
			if (this.hostFontStyleEl.parentNode) {
				this.hostFontStyleEl.parentNode.removeChild(this.hostFontStyleEl);
			}
			this.hostFontStyleEl = null;
		}
	}

	private syncHostFontStyles(): void {
		if (
			!this.hostFontStylesDirty &&
			(this.sheetFontFaces.size === 0
				? !this.hostFontStyleEl &&
					this.hostFontFaces.size === 0 &&
					this.supersededFontFaces.size === 0
				: this.lastHostFontCss === '' ||
					Boolean(this.hostFontStyleEl && this.hostFontStyleEl.parentNode))
		) {
			return;
		}
		this.hostFontStylesDirty = false;
		if (this.sheetFontFaces.size === 0) {
			if (
				this.hostFontStyleEl ||
				this.hostFontFaces.size > 0 ||
				this.supersededFontFaces.size > 0
			) {
				this.removeHostFontStyleEl();
			}
			return;
		}
		let rawCombined = '';
		for (const css of this.sheetFontFaces.values()) {
			if (css) rawCombined = rawCombined ? `${rawCombined}\n${css}` : css;
		}
		const combined = this.loadAssetBlobUrl
			? filterHoistableFontFaces(rawCombined, true)
			: rawCombined;
		if (combined === this.lastHostFontCss) {
			if (
				!combined ||
				(this.hostFontStyleEl && this.hostFontStyleEl.parentNode) ||
				!this.hostDoc.head
			) {
				return;
			}
		}
		this.syncHostFontFaces(combined);
		if (!combined) {
			this.lastHostFontCss = '';
			if (this.hostFontStyleEl && this.hostFontStyleEl.textContent !== '') {
				this.hostFontStyleEl.textContent = '';
			}
			return;
		}
		const head = this.hostDoc.head ?? null;
		if (!head) return;
		if (!this.hostFontStyleEl) {
			const styleEl = this.hostDoc.createElement('style');
			styleEl.setAttribute('data-stomp-fonts', this.instanceId);
			head.appendChild(styleEl);
			this.hostFontStyleEl = styleEl;
		} else if (!this.hostFontStyleEl.parentNode) {
			head.appendChild(this.hostFontStyleEl);
		}
		if (this.hostFontStyleEl.textContent !== combined) {
			this.hostFontStyleEl.textContent = combined;
		}
		this.lastHostFontCss = combined;
	}

	private removeHostPropertyStyleEl(): void {
		this.lastHostPropertyCss = '';
		if (this.hostPropertyStyleEl) {
			this.hostPropertyStyleEl.textContent = '';
			if (this.hostPropertyStyleEl.parentNode) {
				this.hostPropertyStyleEl.parentNode.removeChild(
					this.hostPropertyStyleEl,
				);
			}
			this.hostPropertyStyleEl = null;
		}
	}

	private syncHostPropertyStyles(): void {
		if (
			!this.hostPropertyStylesDirty &&
			(this.sheetProperties.size === 0
				? !this.hostPropertyStyleEl
				: this.lastHostPropertyCss === '' ||
					Boolean(
						this.hostPropertyStyleEl && this.hostPropertyStyleEl.parentNode,
					))
		) {
			return;
		}
		this.hostPropertyStylesDirty = false;
		if (this.sheetProperties.size === 0) {
			if (this.hostPropertyStyleEl) {
				this.removeHostPropertyStyleEl();
			}
			return;
		}
		let combined = '';
		for (const css of this.sheetProperties.values()) {
			if (css) combined = combined ? `${combined}\n${css}` : css;
		}
		if (!combined) {
			this.removeHostPropertyStyleEl();
			return;
		}
		const head = this.hostDoc.head ?? null;
		if (!head) return;
		if (
			this.hostPropertyStyleEl &&
			this.hostPropertyStyleEl.parentNode &&
			this.lastHostPropertyCss === combined
		) {
			return;
		}
		if (!this.hostPropertyStyleEl) {
			const styleEl = this.hostDoc.createElement('style');
			styleEl.setAttribute('data-stomp-properties', this.instanceId);
			head.appendChild(styleEl);
			this.hostPropertyStyleEl = styleEl;
		} else if (!this.hostPropertyStyleEl.parentNode) {
			head.appendChild(this.hostPropertyStyleEl);
		}
		if (this.hostPropertyStyleEl.textContent !== combined) {
			this.hostPropertyStyleEl.textContent = combined;
		}
		this.lastHostPropertyCss = combined;
	}

	private applyClassAttr(
		nodeId: number,
		node: HostDOMElementLike,
		value: string,
	): void {
		const roleClass =
			this.rootRoles.size > 0 ? this.rootRoles.get(nodeId) : undefined;
		const trimmed = value.trim();
		const nextClass = roleClass
			? trimmed
				? `${roleClass} ${trimmed}`
				: roleClass
			: trimmed;
		setElementClassName(node, nextClass, this.svgNodeIds.has(nodeId));
		this.recordCosmeticClasses(trimmed);
	}

	private isPopupOrMenuElement(
		nodeId: number,
		node: HostDOMElementLike,
	): boolean {
		const tag = this.nodeTagNames.get(nodeId) ?? '';
		if (tag === 'g-popup' || tag === 'g-menu') return true;
		if (typeof node.getAttribute !== 'function') return false;
		if (node.getAttribute('role') === 'menu') return true;
		const jsaction = node.getAttribute('jsaction');
		if (jsaction !== null && jsaction !== undefined) return true;
		const ariaHasPopup = node.getAttribute('aria-haspopup');
		if (ariaHasPopup !== null && ariaHasPopup !== undefined) return true;
		return false;
	}

	private flushSubtreeLayout(nodeId: number, node: HostDOMElementLike): void {
		this.dirtyLayoutNodeIds.add(nodeId);
		this.priorityLayoutNodeIds.add(nodeId);
		const queue: HostDOMNodeLike[] = [node];
		let head = 0;
		let visited = 0;
		while (head < queue.length && visited < 64) {
			const cur = queue[head++] as
				| (HostDOMNodeLike & {
						children?: ArrayLike<HostDOMElementLike>;
				  })
				| undefined;
			if (!cur) continue;
			visited += 1;
			const curId = this.nodeIds.get(cur);
			if (curId !== undefined && curId > 0) {
				this.dirtyLayoutNodeIds.add(curId);
				this.priorityLayoutNodeIds.add(curId);
			}
			const children = cur.children;
			if (children && typeof children.length === 'number') {
				for (let i = 0; i < children.length && queue.length < 64; i++) {
					queue.push(children[i]);
				}
			}
		}
		if (!this.renderBlocked && (this.geometryCache || this.onLayoutSync)) {
			this.syncDirtyLayouts(true);
		}
	}

	private maybeQueueMediaAncestorsForAttr(
		node: HostDOMElementLike,
		attrLower: string,
	): void {
		if (this.mediaNodeIds.size === 0) return;
		if (isMediaLayoutAttr(attrLower) || attrLower.startsWith('data-')) {
			this.queueMediaAncestorsPriority(node);
		}
	}

	private maybeFlushPopupLayout(
		nodeId: number,
		node: HostDOMElementLike,
		attrLower: string,
	): void {
		if (
			attrLower !== 'hidden' &&
			attrLower !== 'aria-expanded' &&
			attrLower !== 'class' &&
			attrLower !== 'style'
		) {
			return;
		}
		if (!this.isPopupOrMenuElement(nodeId, node)) return;
		if (this.pendingAppends.size > 0) {
			this.flushAllPendingAppends();
		}
		this.flushSubtreeLayout(nodeId, node);
	}

	private removeClassAttr(
		nodeId: number,
		node: HostDOMElementLike,
		rawName: string,
	): void {
		const roleClass =
			this.rootRoles.size > 0 ? this.rootRoles.get(nodeId) : undefined;
		if (roleClass) {
			setElementClassName(node, roleClass, this.svgNodeIds.has(nodeId));
		} else {
			node.removeAttribute(rawName);
		}
	}

	private maybePromoteSvgTitle(
		parentId: number,
		childId: number,
		child: HostDOMNodeLike,
	): HostDOMNodeLike {
		if (
			this.nodeTagNames.get(childId) !== 'title' ||
			this.svgNodeIds.has(childId) ||
			!this.svgNodeIds.has(parentId) ||
			this.nodeTagNames.get(parentId) === 'foreignobject' ||
			typeof this.hostDoc.createElementNS !== 'function' ||
			child.nodeType !== 1
		) {
			return child;
		}
		const svgTitle = this.hostDoc.createElementNS(SVG_NAMESPACE, 'title');
		const htmlTitle = child as HostDOMElementLike & {
			attributes?: ArrayLike<{ name: string; value: string }>;
			firstChild?: HostDOMNodeLike | null;
		};
		if (htmlTitle.attributes) {
			for (let i = 0; i < htmlTitle.attributes.length; i++) {
				const attr = htmlTitle.attributes[i];
				svgTitle.setAttribute(attr.name, attr.value);
			}
		} else if (this.writeNodeIdAttr) {
			svgTitle.setAttribute(this.nodeIdAttr, String(childId));
		}
		if (htmlTitle.firstChild !== undefined) {
			while (htmlTitle.firstChild) {
				svgTitle.appendChild(htmlTitle.firstChild);
			}
		} else if (htmlTitle.textContent) {
			svgTitle.textContent = htmlTitle.textContent;
		}
		this.svgNodeIds.add(childId);
		this.setNode(childId, svgTitle, true);
		return svgTitle;
	}

	private applyCommand(cmd: MutationCommand): void {
		if (!this.rootOverflowDirty || !this.rootBackgroundDirty) {
			if (cmd.op === MUTATION_OP.CREATE_EL) {
				const raw = cmd.tagName;
				if (raw.length === 4) {
					const c0 = raw.charCodeAt(0) | 32;
					if (c0 === 104 || c0 === 98) {
						const t = raw.toLowerCase();
						if (t === 'html' || t === 'body') {
							this.rootOverflowDirty = true;
							this.rootBackgroundDirty = true;
						}
					}
				}
			} else if (
				cmd.op === MUTATION_OP.APPEND ||
				cmd.op === MUTATION_OP.INSERT_BEFORE
			) {
				if (this.rootRoles.has(cmd.childId)) {
					this.rootOverflowDirty = true;
					this.rootBackgroundDirty = true;
				}
			} else {
				const nid = (cmd as { nodeId?: number }).nodeId;
				if (nid !== undefined && this.rootRoles.has(nid)) {
					if (cmd.op === MUTATION_OP.SET_STYLE) {
						const rawName = cmd.name;
						const nLen = rawName.length;
						if (nLen >= 3) {
							const c0 = rawName.charCodeAt(0) | 32;
							if (
								(c0 === 97 && nLen === 3) ||
								(c0 === 111 && nLen >= 8) ||
								(c0 === 98 && nLen >= 10)
							) {
								const prop = rawName.toLowerCase();
								if (prop === 'all' || prop.startsWith('overflow')) {
									this.rootOverflowDirty = true;
								}
								if (prop === 'all' || prop.startsWith('background')) {
									this.rootBackgroundDirty = true;
								}
							}
						}
					} else if (
						cmd.op === MUTATION_OP.SET_ATTR ||
						cmd.op === MUTATION_OP.REMOVE_ATTR
					) {
						const attr = cmd.name.toLowerCase();
						if (attr === 'style') {
							this.rootOverflowDirty = true;
							this.rootBackgroundDirty = true;
						} else if (attr === 'bgcolor' || attr === 'background') {
							this.rootBackgroundDirty = true;
						} else if (
							!attr.startsWith('aria-') &&
							!attr.startsWith('data-vdom-') &&
							attr !== 'title' &&
							attr !== 'lang'
						) {
							this.rootOverflowDirty = true;
							this.rootBackgroundDirty = true;
						}
					} else {
						this.rootOverflowDirty = true;
						this.rootBackgroundDirty = true;
					}
				}
			}
		}
		switch (cmd.op) {
			case MUTATION_OP.CREATE_EL: {
				if (cmd.nodeId === 0) return;
				const rawTag = cmd.tagName;
				if (rawTag === '#shadow-root') {
					if (this.nativeShadowRoots.has(cmd.nodeId)) {
						return;
					}
					const placeholder = this.hostDoc.createElement('div');
					placeholder.style.setProperty('display', 'contents');
					this.shadowRootNodeIds.add(cmd.nodeId);
					this.nodeTagNames.set(cmd.nodeId, '#shadow-root');
					this.setNode(cmd.nodeId, placeholder, true);
					return;
				}
				let tag: string;
				let isSafe: boolean;
				if (SAFE_TAGS.has(rawTag)) {
					tag = rawTag;
					isSafe = true;
				} else {
					tag = rawTag.toLowerCase();
					isSafe = tag !== rawTag && SAFE_TAGS.has(tag);
				}
				if (isSafe) {
					if (tag === 'video' || tag === 'audio') {
						const parked = this.restoreDetachedMediaNode(cmd.nodeId);
						if (parked) {
							this.nodeTagNames.set(cmd.nodeId, tag);
							this.dirtyLayoutNodeIds.add(cmd.nodeId);
							const queued = this.pendingMediaCommands.get(cmd.nodeId);
							if (queued && queued.length > 0) {
								this.pendingMediaCommands.delete(cmd.nodeId);
								for (const pendingCmd of queued) {
									this.handleMediaCommand(pendingCmd);
								}
							}
							return;
						}
					}
					const el = SVG_TAGS.has(tag)
						? typeof this.hostDoc.createElementNS === 'function'
							? this.hostDoc.createElementNS(
									SVG_NAMESPACE,
									SVG_CANONICAL_TAGS.get(tag) ?? tag,
								)
							: this.hostDoc.createElement(tag)
						: this.hostDoc.createElement(SAFE_TAGS.has(rawTag) ? rawTag : tag);
					if (SVG_TAGS.has(tag)) {
						this.svgNodeIds.add(cmd.nodeId);
						if (tag === 'use' || tag === 'image') {
							this.svgHrefMirrorNodeIds.add(cmd.nodeId);
						}
					}
					this.nodeTagNames.set(cmd.nodeId, tag);
					if (this.writeNodeIdAttr) {
						el.setAttribute(this.nodeIdAttr, String(cmd.nodeId));
					}
					this.setNode(cmd.nodeId, el, true);
					this.dirtyLayoutNodeIds.add(cmd.nodeId);
					if (tag === 'video' || tag === 'audio') {
						this.mediaNodeIds.add(cmd.nodeId);
						this.bindMediaElementListeners(cmd.nodeId, el);
						const queued = this.pendingMediaCommands.get(cmd.nodeId);
						if (queued && queued.length > 0) {
							this.pendingMediaCommands.delete(cmd.nodeId);
							for (const pendingCmd of queued) {
								this.handleMediaCommand(pendingCmd);
							}
						}
					}
					if (tag === 'canvas') {
						this.canvasNodeIds.add(cmd.nodeId);
					}
					if (
						tag === 'canvas' &&
						this.onCanvasTransfer &&
						!this.transferredCanvases.has(cmd.nodeId) &&
						typeof (el as unknown as { transferControlToOffscreen?: unknown })
							.transferControlToOffscreen === 'function'
					) {
						let offscreen: OffscreenCanvas | null = null;
						try {
							offscreen = (
								el as unknown as HTMLCanvasElement
							).transferControlToOffscreen();
						} catch {
							// Ignore if control was already transferred or unsupported in host DOM.
						}
						if (offscreen) {
							this.transferredCanvases.add(cmd.nodeId);
							this.onCanvasTransfer(cmd.nodeId, offscreen);
						}
					}
					return;
				}
				// Remap html/body/head/iframe and inert executable/embedded/style tags inside the host ShadowRoot.
				// Use <div> (not <template>, whose UA `display: none` collapses to 0x0) for <iframe>
				// placeholders so unmounted about:blank resize-sensor iframes participate in layout
				// while remaining in `inertNodeIds` for `mountChildViewport` replacement.
				const isInert = isInertTag(tag);
				const hostTag =
					tag === 'html' || tag === 'body' || tag === 'head' || tag === 'iframe'
						? 'div'
						: isInert
							? 'template'
							: tag;
				let el: HostDOMElementLike;
				try {
					el = this.hostDoc.createElement(hostTag);
				} catch {
					el = this.hostDoc.createElement('div');
				}
				if (this.writeNodeIdAttr) {
					el.setAttribute(this.nodeIdAttr, String(cmd.nodeId));
				}
				if (tag === 'html') {
					setElementClassName(el, this.htmlClass);
					this.rootRoles.set(cmd.nodeId, this.htmlClass);
				} else if (tag === 'body') {
					setElementClassName(el, this.bodyClass);
					this.rootRoles.set(cmd.nodeId, this.bodyClass);
				} else if (tag === 'head' || isInert) {
					if (tag !== 'iframe') {
						el.style.setProperty('display', 'none');
					}
					if (isInert) {
						this.inertNodeIds.add(cmd.nodeId);
					}
				}
				this.nodeTagNames.set(cmd.nodeId, tag);
				this.setNode(cmd.nodeId, el, true);
				this.dirtyLayoutNodeIds.add(cmd.nodeId);
				return;
			}
			case MUTATION_OP.CREATE_TEXT: {
				if (cmd.nodeId === 0) return;
				const text = this.hostDoc.createTextNode(cmd.text);
				this.setNode(cmd.nodeId, text, false);
				return;
			}
			case MUTATION_OP.SET_ATTR: {
				const node = this.getNode(cmd.nodeId) as HostDOMElementLike | undefined;
				if (!node || node.nodeType !== 1) return;
				this.dirtyLayoutNodeIds.add(cmd.nodeId);
				const rawName = cmd.name;
				if (rawName === this.nodeIdAttr) return;
				if (!isValidHostAttrName(rawName)) return;
				if (rawName === 'class') {
					this.applyClassAttr(cmd.nodeId, node, cmd.value);
					this.maybeQueueMediaAncestorsForAttr(node, 'class');
					this.maybeFlushPopupLayout(cmd.nodeId, node, 'class');
					return;
				}
				const attrLower = rawName.toLowerCase();
				if (
					(attrLower === 'width' || attrLower === 'height') &&
					this.transferredCanvases.has(cmd.nodeId)
				) {
					return;
				}
				// Prevent guest DOM from overwriting node-id routing, srcdoc, or executing host inline JS.
				if (
					attrLower === this.nodeIdAttrLower ||
					attrLower === 'srcdoc' ||
					(attrLower.length >= 2 &&
						attrLower.charCodeAt(0) === 111 &&
						attrLower.charCodeAt(1) === 110)
				) {
					return;
				}
				const nodeTag = this.nodeTagNames.get(cmd.nodeId);
				// Never let host <form> hold raw external action/target or host <a>/<area> open raw tabs.
				if (
					nodeTag === 'form' &&
					(attrLower === 'action' || attrLower === 'target')
				) {
					return;
				}
				if ((nodeTag === 'a' || nodeTag === 'area') && attrLower === 'target') {
					return;
				}
				if (
					(nodeTag === 'button' || nodeTag === 'input') &&
					(attrLower === 'formaction' || attrLower === 'formtarget')
				) {
					return;
				}
				if (attrLower === 'class') {
					this.applyClassAttr(cmd.nodeId, node, cmd.value);
					this.maybeQueueMediaAncestorsForAttr(node, 'class');
					this.maybeFlushPopupLayout(cmd.nodeId, node, 'class');
					return;
				}
				if (attrLower === 'style') {
					const isHtmlRoot = this.rootRoles.get(cmd.nodeId) === this.htmlClass;
					const pendingUrls = this.loadAssetBlobUrl
						? new Set<string>()
						: undefined;
					const safeStyle = this.rewriteInlineStyleAttr(
						cmd.value,
						pendingUrls,
						isHtmlRoot,
					);
					node.setAttribute(rawName, safeStyle);
					this.maybeQueueMediaAncestorsForAttr(node, 'style');
					this.maybeFlushPopupLayout(cmd.nodeId, node, 'style');
					if (this.collapsedNodeIds.has(cmd.nodeId)) {
						node.style.setProperty('display', 'none', 'important');
					}
					const isChildViewport = this.childViewports.has(cmd.nodeId);
					if (isChildViewport || nodeTag === 'iframe') {
						for (const attr of [
							'width',
							'height',
							'frameborder',
							'scrolling',
						]) {
							const existingVal = node.getAttribute?.(attr);
							if (existingVal !== null && existingVal !== undefined) {
								syncIframePresentationAttribute(
									node,
									attr,
									existingVal,
									safeStyle,
								);
							}
						}
						if (isChildViewport) {
							this.syncChildViewportOverflow(cmd.nodeId, node);
						}
					}
					if (pendingUrls && pendingUrls.size > 0) {
						const { key, gen } = this.bumpAttrGen(cmd.nodeId, 'style');
						void this.fetchCssAssetBlobs(pendingUrls).then((changed) => {
							if (
								!changed ||
								this.disposed ||
								this.attrResolveGen.get(key) !== gen ||
								this.getNode(cmd.nodeId) !== node
							) {
								return;
							}
							node.setAttribute(
								rawName,
								this.rewriteInlineStyleAttr(cmd.value, undefined, isHtmlRoot),
							);
						});
					}
					return;
				}
				const outName = this.svgNodeIds.has(cmd.nodeId)
					? (SVG_CANONICAL_ATTRS.get(attrLower) ?? rawName)
					: rawName;
				if (SAFE_ATTRS.has(attrLower)) {
					if (
						attrLower === 'value' &&
						(nodeTag === 'input' || nodeTag === 'textarea') &&
						this.isNodeFocusedEditable(cmd.nodeId, node)
					) {
						const editable = node as HostDOMElementLike & {
							value?: string;
							selectionStart?: number | null;
							selectionEnd?: number | null;
							setSelectionRange?: (start: number, end: number) => void;
						};
						const recent = this.recentUserValues.get(cmd.nodeId);
						if (
							recent &&
							recent.history.has(cmd.value) &&
							Date.now() - recent.lastInputTime < 1500
						) {
							return;
						}
						const prevVal =
							typeof editable.value === 'string' ? editable.value : undefined;
						const prevStart =
							typeof editable.selectionStart === 'number'
								? editable.selectionStart
								: null;
						const prevEnd =
							typeof editable.selectionEnd === 'number'
								? editable.selectionEnd
								: null;
						const safeOutValue =
							this.namespaceCustomProps &&
							this.svgNodeIds.has(cmd.nodeId) &&
							isSvgCssVarAttr(attrLower) &&
							cmd.value.indexOf('--') >= 0 &&
							cmd.value.indexOf('(') >= 0
								? namespaceCustomPropertiesInValue(cmd.value, this.cssPrefix)
								: cmd.value;
						node.setAttribute(outName, safeOutValue);
						if (prevVal !== undefined && editable.value !== prevVal) {
							try {
								editable.value = prevVal;
							} catch {
								// Ignore read-only value errors.
							}
						}
						if (prevStart !== null && prevEnd !== null) {
							try {
								if (typeof editable.setSelectionRange === 'function') {
									editable.setSelectionRange(prevStart, prevEnd);
								} else {
									editable.selectionStart = prevStart;
									editable.selectionEnd = prevEnd;
								}
							} catch {
								// Ignore selection errors on non-selectable input types.
							}
						}
						return;
					}
					const safeOutValue =
						this.namespaceCustomProps &&
						this.svgNodeIds.has(cmd.nodeId) &&
						isSvgCssVarAttr(attrLower) &&
						cmd.value.indexOf('--') >= 0 &&
						cmd.value.indexOf('(') >= 0
							? namespaceCustomPropertiesInValue(cmd.value, this.cssPrefix)
							: cmd.value;
					node.setAttribute(outName, safeOutValue);
					this.maybeQueueMediaAncestorsForAttr(node, attrLower);
					this.maybeFlushPopupLayout(cmd.nodeId, node, attrLower);
					const isChildViewport = this.childViewports.has(cmd.nodeId);
					if (
						(isChildViewport || nodeTag === 'iframe') &&
						(attrLower === 'width' ||
							attrLower === 'height' ||
							attrLower === 'frameborder' ||
							attrLower === 'scrolling')
					) {
						syncIframePresentationAttribute(node, attrLower, cmd.value);
						if (isChildViewport) {
							this.syncChildViewportOverflow(cmd.nodeId, node);
						}
					}
					return;
				}
				let outValue = cmd.value;
				const isSvgHref =
					(attrLower === 'href' || attrLower === 'xlink:href') &&
					this.svgNodeIds.has(cmd.nodeId);
				const isInertNode = this.inertNodeIds.has(cmd.nodeId);
				const tagForSrc = this.nodeTagNames.get(cmd.nodeId) ?? '';
				const isMediaSrcAttr =
					attrLower === 'src' && (isInertNode || isMediaSrcTag(tagForSrc));
				const isFetchedMediaAttr =
					isMediaSrcAttr ||
					attrLower === 'poster' ||
					attrLower === 'background' ||
					attrLower === 'data' ||
					isSvgHref ||
					(isInertNode && (attrLower === 'href' || attrLower === 'xlink:href'));
				if (isSingleUrlAttr(attrLower)) {
					if (!isSafeUrlAttrValue(outValue)) return;
					if (
						isFetchedMediaAttr &&
						attrLower === 'src' &&
						!outValue &&
						(tagForSrc === 'video' || tagForSrc === 'audio')
					) {
						this.nodeAttachedMs.delete(cmd.nodeId);
					}
					if (isFetchedMediaAttr && outValue) {
						const compactLower =
							stripAsciiControlAndSpace(outValue).toLowerCase();
						if (
							attrLower === 'src' &&
							compactLower.startsWith('blob:') &&
							(this.nodeAttachedMs.has(cmd.nodeId) ||
								((tagForSrc === 'video' || tagForSrc === 'audio') &&
									!this.isHostOwnedBlobUrl(outValue)))
						) {
							// Preserve host MediaSource blob URLs attached via media_attach_ms
							// and ignore synthetic/cross-origin worker blob: URLs on media elements.
							return;
						}
						if (!isBlobDataOrHash(compactLower)) {
							const isStreamingMediaSrc =
								attrLower === 'src' &&
								(tagForSrc === 'video' ||
									tagForSrc === 'audio' ||
									tagForSrc === 'source');
							if (isInertNode) {
								const absOrRaw = this.resolveUrl
									? this.resolveUrl(outValue, this.baseUrl)
									: this.resolveAbsUrl(outValue);
								if (
									!isSafeUrlAttrValue(absOrRaw) ||
									absOrRaw === 'about:invalid'
								) {
									return;
								}
								if (
									!this.resolveUrl &&
									(absOrRaw.startsWith('https://') ||
										absOrRaw.startsWith('http://'))
								) {
									return;
								}
								outValue = absOrRaw;
							} else if (isStreamingMediaSrc && this.resolveUrl) {
								const resolved = this.resolveUrl(outValue, this.baseUrl);
								if (
									!resolved ||
									resolved === 'about:invalid' ||
									!isSafeUrlAttrValue(resolved)
								) {
									return;
								}
								outValue = resolved;
							} else if (this.loadAssetBlobUrl) {
								const absUrl = this.resolveAbsUrl(outValue);
								if (!isSafeUrlAttrValue(absUrl) || absUrl === 'about:invalid') {
									return;
								}
								if (
									absUrl.startsWith('http://') ||
									absUrl.startsWith('https://')
								) {
									const { baseUrl: fetchBaseUrl, hash: urlHash } =
										splitUrlFragment(absUrl);
									const cached = this.resolvedBlobUrls.get(fetchBaseUrl);
									if (cached) {
										outValue = urlHash ? `${cached}${urlHash}` : cached;
									} else {
										const { key, gen } = this.bumpAttrGen(
											cmd.nodeId,
											attrLower,
										);
										const applyFetchedBlob = (blobUrl: string): void => {
											this.setResolvedBlobUrl(fetchBaseUrl, blobUrl);
											const finalValue = urlHash
												? `${blobUrl}${urlHash}`
												: blobUrl;
											if (isSvgHref) {
												this.setSvgHrefAttr(
													cmd.nodeId,
													node,
													attrLower,
													finalValue,
												);
											} else {
												node.setAttribute(outName, finalValue);
											}
											if (attrLower === 'src' && nodeTag === 'img') {
												this.bindHostImageLoadListeners(
													cmd.nodeId,
													node,
													absUrl,
												);
											}
											if (
												attrLower === 'src' &&
												this.mediaNodeIds.has(cmd.nodeId)
											) {
												this.bindMediaElementListeners(cmd.nodeId, node);
											} else if (attrLower === 'src' && nodeTag === 'source') {
												const parentEl = node.parentNode as
													| (HostDOMElementLike & {
															tagName?: string;
															load?: () => void;
															play?: () => Promise<unknown> | void;
															autoplay?: boolean;
													  })
													| null;
												const parentTag = parentEl?.tagName?.toLowerCase();
												if (parentTag === 'video' || parentTag === 'audio') {
													try {
														parentEl?.load?.();
														if (
															parentEl?.autoplay &&
															typeof parentEl.play === 'function'
														) {
															void Promise.resolve(parentEl.play()).catch(
																() => {},
															);
														}
													} catch {
														// Ignore media load/play errors on mock or detached elements.
													}
												}
											}
										};
										const attemptFetch = (allowRetry: boolean): void => {
											if (
												this.disposed ||
												this.attrResolveGen.get(key) !== gen ||
												this.getNode(cmd.nodeId) !== node
											) {
												return;
											}
											const isHighPriorityImg =
												isSvgHref ||
												(nodeTag === 'img' &&
													!isLazyLoadingAttr(node.getAttribute?.('loading')) &&
													(this.inflightBlobFetches.size <
														resolveMaxHighPriorityImageFetches() ||
														this.isRecentInteraction()));
											const cacheGen = this.blobCacheGen;
											void this.fetchAssetBlobUrlDeduped(
												fetchBaseUrl,
												isHighPriorityImg,
											).then((blobUrl) => {
												if (
													this.disposed ||
													cacheGen !== this.blobCacheGen ||
													this.attrResolveGen.get(key) !== gen ||
													this.getNode(cmd.nodeId) !== node
												) {
													return;
												}
												if (!blobUrl) {
													if (
														allowRetry &&
														nodeTag === 'img' &&
														(this.failedImageRetryCounts.get(fetchBaseUrl) ??
															0) < 1
													) {
														this.failedImageRetryCounts.set(
															fetchBaseUrl,
															(this.failedImageRetryCounts.get(fetchBaseUrl) ??
																0) + 1,
														);
														this.failedBlobUrls.delete(fetchBaseUrl);
														const retryTimerId = setTimeout(() => {
															this.imageRetryTimers.delete(retryTimerId);
															if (
																!this.disposed &&
																cacheGen === this.blobCacheGen &&
																this.attrResolveGen.get(key) === gen &&
																this.getNode(cmd.nodeId) === node
															) {
																attemptFetch(false);
															}
														}, IMAGE_FETCH_RETRY_DELAY_MS);
														this.imageRetryTimers.add(retryTimerId);
														return;
													}
													if (attrLower === 'src' && nodeTag === 'img') {
														this.onImageLoadState?.({
															nodeId: cmd.nodeId,
															loaded: false,
															naturalWidth: 0,
															naturalHeight: 0,
															src: absUrl,
														});
													}
													return;
												}
												applyFetchedBlob(blobUrl);
											});
										};
										const startFetch = () => attemptFetch(true);
										if (
											attrLower === 'src' &&
											nodeTag === 'img' &&
											this.shouldDeferLazyImage(node)
										) {
											this.scheduleLazyImageFetch(node, attrLower, startFetch);
										} else {
											startFetch();
										}
										return;
									}
								} else {
									outValue = absUrl;
								}
							} else if (this.resolveUrl) {
								const resolved = this.resolveUrl(outValue, this.baseUrl);
								if (
									!resolved ||
									resolved === 'about:invalid' ||
									!isSafeUrlAttrValue(resolved)
								) {
									return;
								}
								outValue = resolved;
							} else {
								const absUrl = this.resolveAbsUrl(outValue);
								if (
									absUrl.startsWith('http://') ||
									absUrl.startsWith('https://')
								) {
									return;
								}
								outValue = absUrl;
							}
						}
					} else if (this.resolveUrl && outValue) {
						const compactLower =
							stripAsciiControlAndSpace(outValue).toLowerCase();
						if (!isBlobDataOrHash(compactLower)) {
							const absOrRaw = this.resolveAbsUrl(outValue);
							if (
								!isSafeUrlAttrValue(absOrRaw) ||
								absOrRaw === 'about:invalid'
							) {
								return;
							}
							outValue = absOrRaw;
						}
					}
				} else if (attrLower === 'ping') {
					let start = 0;
					const val = cmd.value;
					for (let j = 0; j <= val.length; j++) {
						if (j === val.length || val.charCodeAt(j) <= 0x20) {
							if (j > start && !isSafeUrlAttrValue(val.slice(start, j))) {
								return;
							}
							start = j + 1;
						}
					}
				} else if (attrLower === 'media') {
					const tag = this.nodeTagNames.get(cmd.nodeId);
					if (tag === 'source') {
						const rawMedia = cmd.value.trim();
						if (rawMedia) {
							this.sourceMediaAttrs.set(cmd.nodeId, rawMedia);
							if (this.mediaEnv) {
								outValue = evaluateMediaQuery(rawMedia, this.mediaEnv)
									? 'all'
									: 'not all';
							}
						} else {
							this.sourceMediaAttrs.delete(cmd.nodeId);
						}
					}
				} else if (attrLower === 'srcset' || attrLower === 'imagesrcset') {
					if (nodeTag === 'source') {
						this.skippedSourceSrcsets.delete(cmd.nodeId);
						// Defer <source srcset> until the end of the flush batch so a
						// sibling `media` attribute that appears after `srcset` in HTML
						// is evaluated before deciding whether to fetch or skip.
						if (this.inFlushBatch) {
							this.pendingSourceSrcsets.set(cmd.nodeId, {
								node,
								attrLower,
								outName,
								rawValue: cmd.value,
							});
							return;
						}
					}
					const resolvedSrcset = this.applySrcsetAttr(
						cmd.nodeId,
						node,
						nodeTag,
						attrLower,
						outName,
						cmd.value,
						isInertNode,
					);
					if (resolvedSrcset === null) return;
					outValue = resolvedSrcset;
				}
				if (outValue === 'about:invalid') return;
				if (
					this.namespaceCustomProps &&
					this.svgNodeIds.has(cmd.nodeId) &&
					isSvgCssVarAttr(attrLower) &&
					outValue.indexOf('--') >= 0 &&
					outValue.indexOf('(') >= 0
				) {
					outValue = namespaceCustomPropertiesInValue(outValue, this.cssPrefix);
				}
				if (isSvgHref) {
					this.setSvgHrefAttr(cmd.nodeId, node, attrLower, outValue);
				} else {
					node.setAttribute(outName, outValue);
					if (attrLower === 'id') {
						this.recordCosmeticId(outValue);
					}
				}
				if (
					attrLower === 'media' &&
					nodeTag === 'source' &&
					outValue !== 'not all' &&
					!this.pendingSourceSrcsets.has(cmd.nodeId)
				) {
					this.flushSkippedSourceSrcset(cmd.nodeId, node);
				}
				this.maybeQueueMediaAncestorsForAttr(node, attrLower);
				this.maybeFlushPopupLayout(cmd.nodeId, node, attrLower);
				if (attrLower === 'src' && nodeTag === 'img') {
					this.bindHostImageLoadListeners(cmd.nodeId, node, outValue);
				}
				if (attrLower === 'src' && this.mediaNodeIds.has(cmd.nodeId)) {
					this.bindMediaElementListeners(cmd.nodeId, node);
				}
				return;
			}
			case MUTATION_OP.REMOVE_ATTR: {
				const node = this.getNode(cmd.nodeId) as HostDOMElementLike | undefined;
				if (!node || node.nodeType !== 1) return;
				this.dirtyLayoutNodeIds.add(cmd.nodeId);
				const rawName = cmd.name;
				if (rawName === this.nodeIdAttr) return;
				if (!isValidHostAttrName(rawName)) return;
				if (rawName === 'class') {
					this.removeClassAttr(cmd.nodeId, node, rawName);
					this.maybeQueueMediaAncestorsForAttr(node, 'class');
					this.maybeFlushPopupLayout(cmd.nodeId, node, 'class');
					return;
				}
				const attrLower = rawName.toLowerCase();
				if (attrLower === this.nodeIdAttrLower) return;
				if (
					(attrLower === 'width' || attrLower === 'height') &&
					this.transferredCanvases.has(cmd.nodeId)
				) {
					return;
				}
				if (attrLower === 'class') {
					this.removeClassAttr(cmd.nodeId, node, rawName);
					this.maybeQueueMediaAncestorsForAttr(node, 'class');
					this.maybeFlushPopupLayout(cmd.nodeId, node, 'class');
				} else {
					if (
						isSingleUrlAttr(attrLower) ||
						attrLower === 'srcset' ||
						attrLower === 'imagesrcset' ||
						attrLower === 'style'
					) {
						this.bumpAttrGen(cmd.nodeId, attrLower);
					}
					if (attrLower === 'srcset' || attrLower === 'imagesrcset') {
						this.pendingSourceSrcsets.delete(cmd.nodeId);
						this.skippedSourceSrcsets.delete(cmd.nodeId);
					}
					if (attrLower === 'media') {
						this.sourceMediaAttrs.delete(cmd.nodeId);
					}
					if (attrLower === 'src') {
						this.nodeAttachedMs.delete(cmd.nodeId);
					}
					const outName = this.svgNodeIds.has(cmd.nodeId)
						? (SVG_CANONICAL_ATTRS.get(attrLower) ?? rawName)
						: rawName;
					if (
						this.svgNodeIds.has(cmd.nodeId) &&
						(attrLower === 'xlink:href' || attrLower === 'href')
					) {
						if (
							attrLower === 'xlink:href' ||
							this.svgHrefMirrorNodeIds.has(cmd.nodeId)
						) {
							node.removeAttributeNS?.(XLINK_NAMESPACE, 'href');
							node.removeAttribute('xlink:href');
						}
						if (
							attrLower === 'href' ||
							this.svgHrefMirrorNodeIds.has(cmd.nodeId)
						) {
							node.removeAttribute('href');
						}
					} else {
						node.removeAttribute(outName);
						if (
							attrLower === 'media' &&
							this.nodeTagNames.get(cmd.nodeId) === 'source' &&
							!this.pendingSourceSrcsets.has(cmd.nodeId)
						) {
							this.flushSkippedSourceSrcset(cmd.nodeId, node);
						}
						this.maybeQueueMediaAncestorsForAttr(node, attrLower);
						this.maybeFlushPopupLayout(cmd.nodeId, node, attrLower);
						if (
							attrLower === 'style' &&
							this.collapsedNodeIds.has(cmd.nodeId)
						) {
							node.style.setProperty('display', 'none', 'important');
						}
						const isChildViewport = this.childViewports.has(cmd.nodeId);
						const isIframeNode =
							isChildViewport || this.nodeTagNames.get(cmd.nodeId) === 'iframe';
						if (isIframeNode) {
							if (attrLower === 'style') {
								for (const attr of [
									'width',
									'height',
									'frameborder',
									'scrolling',
								]) {
									const existingVal = node.getAttribute?.(attr);
									if (existingVal !== null && existingVal !== undefined) {
										syncIframePresentationAttribute(
											node,
											attr,
											existingVal,
											'',
										);
									}
								}
								if (isChildViewport) {
									this.syncChildViewportOverflow(cmd.nodeId, node);
								}
							} else if (
								attrLower === 'width' ||
								attrLower === 'height' ||
								attrLower === 'frameborder' ||
								attrLower === 'scrolling'
							) {
								syncIframePresentationAttribute(node, attrLower, null);
								if (isChildViewport) {
									this.syncChildViewportOverflow(cmd.nodeId, node);
								}
							}
						}
					}
				}
				return;
			}
			case MUTATION_OP.APPEND: {
				this.pendingRemovedNodes.delete(cmd.childId);
				const parent = this.getNode(cmd.parentId);
				const child =
					this.getNode(cmd.childId) ??
					this.restoreDetachedMediaNode(cmd.childId);
				if (parent && child && this.shadowRootNodeIds.has(cmd.childId)) {
					if (this.nativeShadowRoots.has(cmd.childId)) {
						return;
					}
					const parentTag = this.nodeTagNames.get(cmd.parentId) ?? '';
					const hostEl = parent as unknown as HostElementLike & {
						shadowRoot?: HostShadowRootLike | null;
					};
					if (
						typeof hostEl.attachShadow === 'function' &&
						isAttachShadowAllowedTag(parentTag)
					) {
						let nativeSr: HostShadowRootLike | null;
						try {
							nativeSr =
								hostEl.shadowRoot ??
								hostEl.attachShadow({
									mode: 'open' as unknown as 'closed',
								});
						} catch {
							nativeSr = null;
						}
						if (nativeSr) {
							// Move any children already appended to the placeholder into the native ShadowRoot.
							const cn = (
								child as unknown as {
									childNodes?: ArrayLike<HostDOMNodeLike>;
								}
							).childNodes;
							if (cn && cn.length === 1) {
								try {
									nativeSr.appendChild(cn[0]);
								} catch {
									// Ignore incompatible child moves.
								}
							} else if (cn && cn.length > 1) {
								let idx = 0;
								while (idx < cn.length) {
									const prevLen = cn.length;
									try {
										nativeSr.appendChild(cn[idx]);
									} catch {
										// Ignore incompatible child moves.
									}
									if (cn.length === prevLen) idx++;
								}
							}
							this.nativeShadowRoots.set(cmd.childId, nativeSr);
							this.hostNodeShadowRootId.set(cmd.parentId, cmd.childId);
							this.attachInnerShadowListeners(cmd.childId, nativeSr);
							this.setNode(
								cmd.childId,
								nativeSr as unknown as HostDOMNodeLike,
								false,
							);
							const bufferedSheets = this.shadowRootSheets.get(cmd.childId);
							if (bufferedSheets) {
								for (const [sid, cssText] of bufferedSheets) {
									this.applyShadowRootSheet(cmd.childId, sid, cssText);
								}
							}
							if (cmd.parentId > 0) this.dirtyLayoutNodeIds.add(cmd.parentId);
							return;
						}
					}
				}
				const targetChild = child
					? this.maybePromoteSvgTitle(cmd.parentId, cmd.childId, child)
					: undefined;
				if (parent && targetChild && this.canInsertChild(parent, targetChild)) {
					const resumeMedia = this.collectPlayingMediaToResume(targetChild);
					parent.appendChild(targetChild);
					this.resumePlayingMedia(resumeMedia);
					if (cmd.parentId > 0) this.dirtyLayoutNodeIds.add(cmd.parentId);
					if (cmd.childId > 0) this.dirtyLayoutNodeIds.add(cmd.childId);
					if (this.mediaNodeIds.size > 0 && targetChild.nodeType === 1) {
						const mover = targetChild as { contains?: (n: unknown) => boolean };
						for (const mediaId of this.mediaNodeIds) {
							const mediaNode = this.getNode(mediaId);
							if (
								mediaNode &&
								(mediaNode === targetChild || mover.contains?.(mediaNode))
							) {
								this.priorityLayoutNodeIds.add(mediaId);
								let cur: HostDOMNodeLike | null = mediaNode.parentNode;
								for (let depth = 0; depth < 8 && cur; depth++) {
									const ancId = this.nodeIds.get(cur);
									if (ancId !== undefined && ancId > 0) {
										this.priorityLayoutNodeIds.add(ancId);
									}
									cur =
										cur.parentNode ??
										(cur as unknown as { host?: HostDOMNodeLike }).host ??
										null;
								}
							}
						}
					}
				}
				return;
			}
			case MUTATION_OP.INSERT_BEFORE: {
				this.pendingRemovedNodes.delete(cmd.childId);
				const parent = this.getNode(cmd.parentId);
				const rawChild =
					this.getNode(cmd.childId) ??
					this.restoreDetachedMediaNode(cmd.childId);
				const child = rawChild
					? this.maybePromoteSvgTitle(cmd.parentId, cmd.childId, rawChild)
					: undefined;
				const rawRef = cmd.refId > 0 ? (this.getNode(cmd.refId) ?? null) : null;
				if (parent && child && this.canInsertChild(parent, child)) {
					const safeRef =
						rawRef && rawRef.parentNode === parent && rawRef !== child
							? rawRef
							: null;
					const resumeMedia = this.collectPlayingMediaToResume(child);
					if (safeRef) {
						parent.insertBefore(child, safeRef);
					} else {
						parent.appendChild(child);
					}
					this.resumePlayingMedia(resumeMedia);
					if (cmd.parentId > 0) this.dirtyLayoutNodeIds.add(cmd.parentId);
					if (cmd.childId > 0) this.dirtyLayoutNodeIds.add(cmd.childId);
					if (this.mediaNodeIds.size > 0 && child.nodeType === 1) {
						const mover = child as { contains?: (n: unknown) => boolean };
						for (const mediaId of this.mediaNodeIds) {
							const mediaNode = this.getNode(mediaId);
							if (
								mediaNode &&
								(mediaNode === child || mover.contains?.(mediaNode))
							) {
								this.priorityLayoutNodeIds.add(mediaId);
								let cur: HostDOMNodeLike | null = mediaNode.parentNode;
								for (let depth = 0; depth < 8 && cur; depth++) {
									const ancId = this.nodeIds.get(cur);
									if (ancId !== undefined && ancId > 0) {
										this.priorityLayoutNodeIds.add(ancId);
									}
									cur =
										cur.parentNode ??
										(cur as unknown as { host?: HostDOMNodeLike }).host ??
										null;
								}
							}
						}
					}
				}
				return;
			}
			case MUTATION_OP.REMOVE: {
				const parent = this.getNode(cmd.parentId);
				const child = this.getNode(cmd.childId);
				if (parent && child && child.parentNode === parent) {
					parent.removeChild(child);
				}
				this.transferredCanvases.delete(cmd.childId);
				if (cmd.parentId > 0) {
					this.dirtyLayoutNodeIds.add(cmd.parentId);
				}
				if (child && !child.parentNode) {
					this.pendingRemovedNodes.set(cmd.childId, child);
				} else if (!child) {
					this.cleanupRemovedNodeId(cmd.childId);
				}
				return;
			}
			case MUTATION_OP.SET_TEXT: {
				const node = this.getNode(cmd.nodeId);
				if (node) {
					node.textContent = cmd.text;
					const parentId = node.parentNode
						? this.nodeIds.get(node.parentNode)
						: undefined;
					if (parentId !== undefined && parentId > 0) {
						this.dirtyLayoutNodeIds.add(parentId);
					}
				}
				return;
			}
			case MUTATION_OP.SET_STYLE: {
				const node = this.getNode(cmd.nodeId) as HostDOMElementLike | undefined;
				if (node && node.nodeType === 1) {
					this.dirtyLayoutNodeIds.add(cmd.nodeId);
					const propName = this.namespaceCustomProps
						? namespaceCustomPropertyName(cmd.name, this.cssPrefix)
						: cmd.name;
					const isHtmlRoot = this.rootRoles.get(cmd.nodeId) === this.htmlClass;
					const lowerName = cmd.name.toLowerCase();
					if (!cmd.value) {
						this.bumpAttrGen(cmd.nodeId, `style:${propName}`);
						node.style.removeProperty(propName);
						if (isHtmlRoot && lowerName === 'font-size') {
							node.style.removeProperty('--vdom-rem');
						}
					} else {
						const pendingUrls = this.loadAssetBlobUrl
							? new Set<string>()
							: undefined;
						this.applyStyledProp(node, propName, cmd.value, pendingUrls);
						if (isHtmlRoot && lowerName === 'font-size') {
							const val = cmd.value;
							let cleanFs: string;
							let imp: string | undefined;
							if (val.includes('!')) {
								let end = val.length;
								while (end > 0) {
									const c = val.charCodeAt(end - 1);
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
								if (end > 0 && val.charCodeAt(end - 1) >= 128) {
									const matched = IMPORTANT_SUFFIX_RE.test(val);
									cleanFs = (
										matched ? val.replace(IMPORTANT_SUFFIX_RE, '') : val
									).trim();
									imp = matched ? 'important' : undefined;
								} else if (
									end >= 10 &&
									(val.charCodeAt(end - 9) | 32) === 105 &&
									(val.charCodeAt(end - 8) | 32) === 109 &&
									(val.charCodeAt(end - 7) | 32) === 112 &&
									(val.charCodeAt(end - 6) | 32) === 111 &&
									(val.charCodeAt(end - 5) | 32) === 114 &&
									(val.charCodeAt(end - 4) | 32) === 116 &&
									(val.charCodeAt(end - 3) | 32) === 97 &&
									(val.charCodeAt(end - 2) | 32) === 110 &&
									(val.charCodeAt(end - 1) | 32) === 116
								) {
									let bang = end - 10;
									while (bang >= 0) {
										const c = val.charCodeAt(bang);
										if (
											c === 32 ||
											c === 9 ||
											c === 10 ||
											c === 13 ||
											c === 12 ||
											c === 11
										) {
											bang--;
										} else {
											break;
										}
									}
									if (bang >= 0 && val.charCodeAt(bang) === 33) {
										cleanFs = val.slice(0, bang).trim();
										imp = 'important';
									} else if (bang >= 0 && val.charCodeAt(bang) >= 128) {
										const matched = IMPORTANT_SUFFIX_RE.test(val);
										cleanFs = (
											matched ? val.replace(IMPORTANT_SUFFIX_RE, '') : val
										).trim();
										imp = matched ? 'important' : undefined;
									} else {
										cleanFs = val.trim();
									}
								} else {
									cleanFs = val.trim();
								}
							} else {
								cleanFs = val.trim();
							}
							const resolvedRem = resolveRootFontSizeForRem(cleanFs);
							if (resolvedRem) {
								node.style.setProperty('--vdom-rem', resolvedRem, imp);
							}
						}
						if (pendingUrls && pendingUrls.size > 0) {
							const { key, gen } = this.bumpAttrGen(
								cmd.nodeId,
								`style:${propName}`,
							);
							void this.fetchCssAssetBlobs(pendingUrls).then((changed) => {
								if (
									!changed ||
									this.disposed ||
									this.attrResolveGen.get(key) !== gen ||
									this.getNode(cmd.nodeId) !== node
								) {
									return;
								}
								this.applyStyledProp(node, propName, cmd.value);
							});
						}
					}
					if (this.childViewports.has(cmd.nodeId)) {
						const lowerProp = propName.toLowerCase();
						if (
							lowerProp === 'overflow' ||
							lowerProp === 'overflow-x' ||
							lowerProp === 'overflow-y' ||
							lowerProp === 'height' ||
							lowerProp === 'width' ||
							lowerProp === 'visibility' ||
							lowerProp === 'display'
						) {
							this.syncChildViewportOverflow(cmd.nodeId, node);
						}
					}
					if (
						lowerName === 'display' ||
						lowerName === 'visibility' ||
						lowerName === 'hidden'
					) {
						this.maybeFlushPopupLayout(cmd.nodeId, node, 'style');
					}
				}
				return;
			}
			case MUTATION_OP.SET_SHEET: {
				const {
					baseUrl: sheetBaseUrl,
					shadowRootId,
					css: cleanCss,
				} = parseSheetBaseHeader(cmd.cssText);
				const targetSrId =
					shadowRootId ?? this.sheetShadowRootIds.get(cmd.sheetId);
				if (targetSrId !== undefined && targetSrId > 0) {
					if (!cleanCss.trim()) {
						this.sheetShadowRootIds.delete(cmd.sheetId);
						this.mediaDependentShadowSheets.delete(cmd.sheetId);
						this.sheetBaseUrls.delete(cmd.sheetId);
						this.shadowRootSheets.get(targetSrId)?.delete(cmd.sheetId);
						if (this.sheetFontFaces.delete(cmd.sheetId)) {
							this.hostFontStylesDirty = true;
						}
						if (this.sheetProperties.delete(cmd.sheetId)) {
							this.hostPropertyStylesDirty = true;
						}
						const srStyleMap = this.shadowRootStyleEls.get(targetSrId);
						const existingEl = srStyleMap?.get(cmd.sheetId);
						if (existingEl) {
							existingEl.parentNode?.removeChild(existingEl);
							srStyleMap?.delete(cmd.sheetId);
						}
						return;
					} else {
						this.sheetShadowRootIds.set(cmd.sheetId, targetSrId);
						if (sheetBaseUrl) {
							this.sheetBaseUrls.set(cmd.sheetId, sheetBaseUrl);
						}
						let srMap = this.shadowRootSheets.get(targetSrId);
						if (!srMap) {
							srMap = new Map();
							this.shadowRootSheets.set(targetSrId, srMap);
						}
						srMap.set(cmd.sheetId, cleanCss);
						if (this.nativeShadowRoots.has(targetSrId)) {
							this.applyShadowRootSheet(targetSrId, cmd.sheetId, cleanCss);
						}
						return;
					}
				}
				if (!cleanCss.trim() && cmd.sheetId !== 0) {
					this.rawSheets.delete(cmd.sheetId);
					this.sheetBaseUrls.delete(cmd.sheetId);
					this.mediaDependentSheetIds.delete(cmd.sheetId);
					this.sheets.delete(cmd.sheetId);
					if (this.sheetFontFaces.delete(cmd.sheetId)) {
						this.hostFontStylesDirty = true;
					}
					if (this.sheetProperties.delete(cmd.sheetId)) {
						this.hostPropertyStylesDirty = true;
					}
					this.constructedSheets.delete(cmd.sheetId);
					this.dirtySheetIds.delete(cmd.sheetId);
					const fallbackEl = this.fallbackStyleNodes.get(cmd.sheetId);
					if (fallbackEl) {
						fallbackEl.parentNode?.removeChild(fallbackEl);
						this.fallbackStyleNodes.delete(cmd.sheetId);
					}
					this.lastAdoptedSheets = null;
					this.sheetsDirty = true;
					return;
				}
				this.rawSheets.set(cmd.sheetId, cleanCss);
				if (sheetBaseUrl) {
					this.sheetBaseUrls.set(cmd.sheetId, sheetBaseUrl);
				} else {
					this.sheetBaseUrls.delete(cmd.sheetId);
				}
				const effectiveBase = sheetBaseUrl ?? this.baseUrl;
				const pendingUrls = this.loadAssetBlobUrl
					? new Set<string>()
					: undefined;
				const fontPendingUrls = this.loadAssetBlobUrl
					? new Set<string>()
					: undefined;
				const resolver =
					this.loadAssetBlobUrl || !this.resolveUrl
						? this.makeCssUrlResolver(pendingUrls, effectiveBase)
						: this.resolveUrl;
				const fontResolver =
					this.loadAssetBlobUrl || !this.resolveUrl
						? this.makeCssUrlResolver(fontPendingUrls, effectiveBase, true)
						: this.resolveUrl;
				const prevFontsSize = this.sharedFonts.size;
				const prevKeyframesSize = this.sharedKeyframes.size;
				const scoped = scopeCSS(cleanCss, {
					...this.scopeCssOptions,
					baseUrl: effectiveBase,
					resolveUrl: resolver,
					resolveFontUrl: fontResolver,
				});
				this.sheets.set(cmd.sheetId, scoped.css);
				if (scoped.hasMediaRules) {
					this.mediaDependentSheetIds.add(cmd.sheetId);
				} else {
					this.mediaDependentSheetIds.delete(cmd.sheetId);
				}
				const hoistableFonts = scoped.fontFacesCss
					? filterHoistableFontFaces(
							scoped.fontFacesCss,
							Boolean(this.loadAssetBlobUrl),
						)
					: '';
				const prevFonts = this.sheetFontFaces.get(cmd.sheetId);
				if (hoistableFonts) {
					if (prevFonts !== hoistableFonts) {
						this.sheetFontFaces.set(cmd.sheetId, hoistableFonts);
						this.hostFontStylesDirty = true;
					}
				} else if (!fontPendingUrls || fontPendingUrls.size === 0) {
					if (prevFonts !== undefined) {
						this.sheetFontFaces.delete(cmd.sheetId);
						this.hostFontStylesDirty = true;
					}
				}
				const prevProps = this.sheetProperties.get(cmd.sheetId);
				if (scoped.propertiesCss) {
					if (prevProps !== scoped.propertiesCss) {
						this.sheetProperties.set(cmd.sheetId, scoped.propertiesCss);
						this.hostPropertyStylesDirty = true;
					}
				} else if (prevProps !== undefined) {
					this.sheetProperties.delete(cmd.sheetId);
					this.hostPropertyStylesDirty = true;
				}
				this.dirtySheetIds.add(cmd.sheetId);
				this.sheetsDirty = true;
				if (
					this.sharedFonts.size > prevFontsSize ||
					this.sharedKeyframes.size > prevKeyframesSize
				) {
					const addedFonts: string[] = [];
					if (this.sharedFonts.size > prevFontsSize) {
						let idx = 0;
						for (const key of this.sharedFonts.keys()) {
							if (idx >= prevFontsSize) addedFonts.push(key);
							idx++;
						}
					}
					const addedKeyframes: string[] = [];
					if (this.sharedKeyframes.size > prevKeyframesSize) {
						let idx = 0;
						for (const key of this.sharedKeyframes.keys()) {
							if (idx >= prevKeyframesSize) addedKeyframes.push(key);
							idx++;
						}
					}
					this.rescopeOtherSheetsForSharedMaps(
						cmd.sheetId,
						addedFonts,
						addedKeyframes,
					);
				}
				const hasFontPending = fontPendingUrls && fontPendingUrls.size > 0;
				const hasOtherPending = pendingUrls && pendingUrls.size > 0;
				if (hasFontPending || hasOtherPending) {
					const fontPending = new Set<string>(fontPendingUrls);
					const otherPending = new Set<string>();
					if (pendingUrls) {
						for (const url of pendingUrls) {
							if (FONT_ASSET_URL_RE.test(url)) {
								fontPending.add(url);
							} else if (!fontPending.has(url)) {
								otherPending.add(url);
							}
						}
					}
					const sheetId = cmd.sheetId;
					if (fontPending.size > 0) {
						void this.fetchCssAssetBlobs(fontPending, {
							highPriority: true,
							onAssetResolved: () => this.scheduleSheetRescope(sheetId),
						}).then((changed) => {
							if (
								changed &&
								!this.disposed &&
								this.rawSheets.has(sheetId) &&
								!this.pendingSheetRescopes.has(sheetId)
							) {
								this.scheduleSheetRescope(sheetId);
							}
						});
					}
					if (otherPending.size > 0) {
						void this.fetchCssAssetBlobs(otherPending, {
							highPriority: false,
							onAssetResolved: () => this.scheduleSheetRescope(sheetId),
						}).then((changed) => {
							if (
								changed &&
								!this.disposed &&
								this.rawSheets.has(sheetId) &&
								!this.pendingSheetRescopes.has(sheetId)
							) {
								this.scheduleSheetRescope(sheetId);
							}
						});
					}
				}
				return;
			}
		}
	}

	private applyStyledProp(
		node: HostDOMElementLike,
		propName: string,
		rawValue: string,
		pendingUrls?: Set<string>,
	): void {
		const safeValue = this.rewriteInlineStyleValue(
			rawValue,
			pendingUrls,
			propName,
		);
		if (safeValue.indexOf('!') !== -1) {
			const impMatch = IMPORTANT_SUFFIX_RE.exec(safeValue);
			if (impMatch) {
				const cleanVal = safeValue.slice(0, impMatch.index).trim();
				node.style.setProperty(propName, cleanVal, 'important');
				return;
			}
		}
		node.style.setProperty(propName, safeValue);
	}

	private rewriteInlineStyleValue(
		rawValue: string,
		pendingUrls?: Set<string>,
		propName?: string,
	): string {
		const resolver =
			pendingUrls || this.loadAssetBlobUrl || !this.resolveUrl
				? this.makeCssUrlResolver(pendingUrls)
				: this.resolveUrl;
		let value = rewriteCssUrls(rawValue, this.baseUrl, resolver);
		if (this.namespaceCustomProps) {
			value = namespaceCustomPropertiesInValue(value, this.cssPrefix);
		}
		if (this.scopeViewportUnits) {
			value = scopeViewportUnitsInValue(value);
		}
		value = scopeRemUnitsInValue(value);
		if (propName) {
			const propLower = propName.toLowerCase();
			if (this.hasExplicitColorScheme && propLower === 'color-scheme') {
				value = resolveDualColorScheme(value, this.hostColorScheme);
			}
			if (this.sharedFonts.size > 0) {
				if (propLower === 'font-family') {
					value = rewriteFontFamilyValue(value, this.sharedFonts);
				} else if (propLower === 'font') {
					value = rewriteFontShorthandValue(value, this.sharedFonts);
				} else if (propLower.startsWith('--') && propLower.includes('font')) {
					value = rewriteFontFamilyValue(value, this.sharedFonts);
				}
			}
			if (
				this.sharedKeyframes.size > 0 &&
				(propLower === 'animation' ||
					propLower === 'animation-name' ||
					propLower === '-webkit-animation' ||
					propLower === '-webkit-animation-name')
			) {
				value = rewriteAnimationValue(value, this.sharedKeyframes);
			}
		}
		return value;
	}

	private rewriteInlineStyleAttr(
		rawStyle: string,
		pendingUrls?: Set<string>,
		isHtmlRoot = false,
	): string {
		const resolver =
			pendingUrls || this.loadAssetBlobUrl || !this.resolveUrl
				? this.makeCssUrlResolver(pendingUrls)
				: this.resolveUrl;
		if (
			!this.namespaceCustomProps &&
			!this.scopeViewportUnits &&
			!isHtmlRoot &&
			!/rem/i.test(rawStyle) &&
			!(this.hasExplicitColorScheme && /color-scheme/i.test(rawStyle)) &&
			this.sharedFonts.size === 0 &&
			this.sharedKeyframes.size === 0
		) {
			return rewriteCssUrls(rawStyle, this.baseUrl, resolver);
		}
		const decls = parseDeclarations(rawStyle);
		if (decls.length === 0) {
			return rewriteCssUrls(rawStyle, this.baseUrl, resolver);
		}
		let out = '';
		for (let i = 0; i < decls.length; i++) {
			const d = decls[i];
			const prop = this.namespaceCustomProps
				? namespaceCustomPropertyName(d.property, this.cssPrefix)
				: d.property;
			const val = this.rewriteInlineStyleValue(
				d.value,
				pendingUrls,
				d.property,
			);
			if (i > 0) out += ' ';
			out += `${prop}: ${val}${d.important ? ' !important' : ''};`;
			if (isHtmlRoot && d.property === 'font-size') {
				const resolvedRem = resolveRootFontSizeForRem(d.value);
				if (resolvedRem) {
					out += ` --vdom-rem: ${resolvedRem}${d.important ? ' !important' : ''};`;
				}
			}
		}
		return out;
	}

	/**
	 * Propagates the guest `<html>` / `<body>` overflow onto the scroll container
	 * (`rootEl`), as a browser does for the viewport: the root element's value
	 * wins unless it is `visible`, then the body's applies. A fullscreen page
	 * with `overflow: hidden` (a WebGL game) never shows a scrollbar.
	 */
	private syncRootStyles(): void {
		if (this.renderBlocked) return;
		const doOverflow =
			this.rootOverflowDirty && this.defaultRootOverflow !== 'hidden';
		const doBackground = this.rootBackgroundDirty;
		if (this.rootOverflowDirty) this.rootOverflowDirty = false;
		if (this.rootBackgroundDirty) this.rootBackgroundDirty = false;
		if (!doOverflow && !doBackground) return;
		if (this.rootRoles.size === 0) return;

		let htmlId: number | null = null;
		let bodyId: number | null = null;
		let htmlEl: HostDOMElementLike | undefined;
		let bodyEl: HostDOMElementLike | undefined;
		for (const [id, role] of this.rootRoles) {
			const candidate = this.nodes.get(id) as HostDOMElementLike | undefined;
			if (!candidate || typeof candidate.setAttribute !== 'function') continue;
			if (role === this.htmlClass) {
				htmlId = id;
				htmlEl = candidate;
			} else if (role === this.bodyClass) {
				bodyId = id;
				bodyEl = candidate;
			}
		}

		// Clear previous suppression attributes in one batch before sampling so
		// ScopedCSS `!important` rules (overflow: visible / background: none) do
		// not hide the element's true author styles from getComputedStyle.
		if (doOverflow && this.overflowPropagatedNodeId !== null) {
			const prevEl = this.nodes.get(this.overflowPropagatedNodeId) as
				HostDOMElementLike | undefined;
			prevEl?.removeAttribute?.('data-vdom-overflow-propagated');
			this.overflowPropagatedNodeId = null;
		}
		if (doBackground && this.bgPropagatedNodeId !== null) {
			const prevEl = this.nodes.get(this.bgPropagatedNodeId) as
				HostDOMElementLike | undefined;
			prevEl?.removeAttribute?.('data-vdom-bg-propagated');
			this.bgPropagatedNodeId = null;
		}

		// Sample getComputedStyle at most once per element for the whole flush.
		let htmlCs: CSSStyleDeclaration | null | undefined;
		let bodyCs: CSSStyleDeclaration | null | undefined;
		const getCs = (
			el: HostDOMElementLike | undefined,
		): CSSStyleDeclaration | null => {
			if (!el) return null;
			if (el === htmlEl) {
				if (htmlCs !== undefined) return htmlCs;
				try {
					htmlCs =
						typeof getComputedStyle === 'function'
							? getComputedStyle(el as unknown as Element)
							: null;
				} catch {
					htmlCs = null;
				}
				return htmlCs;
			}
			if (el === bodyEl) {
				if (bodyCs !== undefined) return bodyCs;
				try {
					bodyCs =
						typeof getComputedStyle === 'function'
							? getComputedStyle(el as unknown as Element)
							: null;
				} catch {
					bodyCs = null;
				}
				return bodyCs;
			}
			try {
				return typeof getComputedStyle === 'function'
					? getComputedStyle(el as unknown as Element)
					: null;
			} catch {
				return null;
			}
		};

		let nextOverflowEl: HostDOMElementLike | undefined;
		let nextOverflowId: number | null = null;
		let nx = '';
		let ny = '';
		if (doOverflow) {
			const readOverflow = (
				el: HostDOMElementLike | undefined,
			): [string, string] => {
				if (!el) return ['visible', 'visible'];
				const cs = getCs(el);
				if (cs && (cs.overflowX || cs.overflowY)) {
					return [cs.overflowX || 'visible', cs.overflowY || 'visible'];
				}
				const st = el?.style as
					| {
							getPropertyValue?: (name: string) => string;
					  }
					| undefined;
				const get = (n: string): string =>
					(st && typeof st.getPropertyValue === 'function'
						? st.getPropertyValue(n)
						: '') || '';
				const both = get('overflow') || 'visible';
				return [get('overflow-x') || both, get('overflow-y') || both];
			};
			let [x, y] = readOverflow(htmlEl);
			if (x !== 'visible' || y !== 'visible') {
				nextOverflowEl = htmlEl;
				nextOverflowId = htmlId;
				if (x === 'visible' && y !== 'visible') {
					const [bx] = readOverflow(bodyEl);
					if (bx === 'hidden' || bx === 'clip') {
						x = bx;
					}
				}
			} else {
				[x, y] = readOverflow(bodyEl);
				if (x !== 'visible' || y !== 'visible') {
					nextOverflowEl = bodyEl;
					nextOverflowId = bodyId;
				}
			}
			const map = (v: string): string =>
				v === 'hidden' || v === 'clip'
					? 'hidden'
					: v === 'scroll'
						? 'scroll'
						: 'auto';
			nx = map(x);
			ny = map(y);
		}

		let nextBgEl: HostDOMElementLike | undefined;
		let nextBgId: number | null = null;
		let nextColor = '';
		let nextImage = '';
		let nextPosition = '';
		let nextSize = '';
		let nextRepeat = '';
		let nextAttachment = '';
		if (doBackground) {
			const readBg = (
				el: HostDOMElementLike | undefined,
			): {
				color: string;
				image: string;
				position: string;
				size: string;
				repeat: string;
				attachment: string;
			} => {
				if (!el) {
					return {
						color: '',
						image: '',
						position: '',
						size: '',
						repeat: '',
						attachment: '',
					};
				}
				const cs = getCs(el);
				if (cs && (cs.backgroundColor || cs.backgroundImage)) {
					return {
						color: cs.backgroundColor || '',
						image: cs.backgroundImage || '',
						position: cs.backgroundPosition || '',
						size: cs.backgroundSize || '',
						repeat: cs.backgroundRepeat || '',
						attachment: cs.backgroundAttachment || '',
					};
				}
				const st = el?.style as
					| {
							getPropertyValue?: (name: string) => string;
					  }
					| undefined;
				const get = (n: string): string =>
					(st && typeof st.getPropertyValue === 'function'
						? st.getPropertyValue(n)
						: '') || '';
				let bgColor = get('background-color');
				let bgImage = get('background-image');
				const bgPosition = get('background-position');
				const bgSize = get('background-size');
				const bgRepeat = get('background-repeat');
				const bgAttachment = get('background-attachment');
				if (!bgColor && !bgImage) {
					const shorthand = get('background').trim();
					if (shorthand) {
						if (shorthand.indexOf('(') !== -1 && BG_IMAGE_RE.test(shorthand)) {
							bgImage = shorthand;
						} else {
							bgColor = shorthand;
						}
					}
				}
				if (!bgColor && el === bodyEl) {
					bgColor = el.getAttribute?.('bgcolor') ?? '';
				}
				return {
					color: bgColor,
					image: bgImage,
					position: bgPosition,
					size: bgSize,
					repeat: bgRepeat,
					attachment: bgAttachment,
				};
			};
			let picked = readBg(htmlEl);
			if (!isTransparentCssBg(picked.color, picked.image)) {
				nextBgEl = htmlEl;
				nextBgId = htmlId;
			} else {
				picked = readBg(bodyEl);
				if (!isTransparentCssBg(picked.color, picked.image)) {
					nextBgEl = bodyEl;
					nextBgId = bodyId;
				}
			}
			nextColor = picked.color;
			nextImage = picked.image;
			if (!nextBgEl || isTransparentCssBg(nextColor, nextImage)) {
				nextColor = '';
				nextImage = '';
				nextBgEl = undefined;
				nextBgId = null;
			} else if (nextImage.length >= 4 && isCssNoneValue(nextImage)) {
				nextImage = '';
			} else {
				nextPosition = picked.position;
				nextSize = picked.size;
				nextRepeat = picked.repeat;
				nextAttachment = picked.attachment;
			}
		}

		// Apply suppression attributes in one batch after all getComputedStyle
		// reads so we never interleave DOM writes with style reads.
		if (doOverflow && nextOverflowEl && nextOverflowId !== null) {
			nextOverflowEl.setAttribute?.('data-vdom-overflow-propagated', '');
			this.overflowPropagatedNodeId = nextOverflowId;
		}
		if (doBackground && nextBgEl && nextBgId !== null) {
			nextBgEl.setAttribute?.('data-vdom-bg-propagated', '');
			this.bgPropagatedNodeId = nextBgId;
		}

		if (
			doOverflow &&
			(nx !== this.rootOverflowX || ny !== this.rootOverflowY)
		) {
			this.rootOverflowX = nx;
			this.rootOverflowY = ny;
			this.rootEl.style.setProperty('overflow-x', nx);
			this.rootEl.style.setProperty('overflow-y', ny);
		}
		if (
			doBackground &&
			(nextColor !== this.lastRootBgColor ||
				nextImage !== this.lastRootBgImage ||
				nextPosition !== this.lastRootBgPosition ||
				nextSize !== this.lastRootBgSize ||
				nextRepeat !== this.lastRootBgRepeat ||
				nextAttachment !== this.lastRootBgAttachment)
		) {
			this.lastRootBgColor = nextColor;
			this.lastRootBgImage = nextImage;
			this.lastRootBgPosition = nextPosition;
			this.lastRootBgSize = nextSize;
			this.lastRootBgRepeat = nextRepeat;
			this.lastRootBgAttachment = nextAttachment;
			const setOrRemove = (prop: string, val: string): void => {
				if (val) {
					this.rootEl.style.setProperty(prop, val);
				} else {
					this.rootEl.style.removeProperty(prop);
				}
			};
			setOrRemove('background-color', nextColor);
			setOrRemove('background-image', nextImage);
			setOrRemove('background-position', nextPosition);
			setOrRemove('background-size', nextSize);
			setOrRemove('background-repeat', nextRepeat);
			setOrRemove('background-attachment', nextAttachment);
		}
	}

	private syncStyleSheets(): void {
		if (this.dirtySheetIds.size === 0 && this.lastAdoptedSheets !== null) {
			return;
		}
		this.syncHostFontStyles();
		this.syncHostPropertyStyles();
		if (
			typeof CSSStyleSheet !== 'undefined' &&
			typeof CSSStyleSheet.prototype.replaceSync === 'function' &&
			'adoptedStyleSheets' in this.shadowRoot &&
			Array.isArray(this.shadowRoot.adoptedStyleSheets)
		) {
			for (const id of this.dirtySheetIds) {
				const css = this.sheets.get(id);
				if (css === undefined) continue;
				let sheet = this.constructedSheets.get(id);
				if (!sheet) {
					sheet = new CSSStyleSheet();
					this.constructedSheets.set(id, sheet);
				}
				if (typeof sheet.replaceSync === 'function') {
					sheet.replaceSync(css);
				}
			}
			let orderedIds: number[];
			if (this.sheets.size === 0) {
				orderedIds = [];
			} else if (this.sheets.size === 1) {
				orderedIds = [this.sheets.keys().next().value as number];
			} else {
				const cmp = (a: number, b: number) => {
					if (a === b) return 0;
					// Host reset sheet (0) always comes first; cosmetic sheets (< 0) last.
					if (a === 0) return -1;
					if (b === 0) return 1;
					if (a < 0 && b >= 0) return 1;
					if (b < 0 && a >= 0) return -1;
					return a - b;
				};
				orderedIds = new Array<number>(this.sheets.size);
				let idIdx = 0;
				let sorted = true;
				for (const id of this.sheets.keys()) {
					if (idIdx > 0 && cmp(id, orderedIds[idIdx - 1]) < 0) {
						sorted = false;
					}
					orderedIds[idIdx++] = id;
				}
				if (!sorted) orderedIds.sort(cmp);
			}
			const constructed: CSSStyleSheet[] = [];
			for (const id of orderedIds) {
				const sheet = this.constructedSheets.get(id);
				if (sheet) constructed.push(sheet);
			}
			let listChanged =
				this.lastAdoptedSheets === null ||
				this.lastAdoptedSheets.length !== constructed.length;
			if (!listChanged && this.lastAdoptedSheets) {
				for (let i = 0; i < constructed.length; i++) {
					if (this.lastAdoptedSheets[i] !== constructed[i]) {
						listChanged = true;
						break;
					}
				}
			}
			if (listChanged) {
				this.shadowRoot.adoptedStyleSheets = constructed;
				this.lastAdoptedSheets = constructed;
			}
			this.dirtySheetIds.clear();
			return;
		}

		// Fallback inside the closed shadow root when CSSStyleSheet.replaceSync is
		// absent (e.g. headless mock environments). Never touches the host document.
		for (const id of this.dirtySheetIds) {
			const css = this.sheets.get(id);
			if (css === undefined) continue;
			let styleEl = this.fallbackStyleNodes.get(id);
			if (!styleEl) {
				styleEl = this.hostDoc.createElement('style');
				this.shadowRoot.appendChild(styleEl);
				this.fallbackStyleNodes.set(id, styleEl);
			}
			if (styleEl.textContent !== css) {
				styleEl.textContent = css;
			}
		}
		this.dirtySheetIds.clear();
	}

	private getRootOrigin(): { x: number; y: number } {
		if (typeof this.rootEl.getBoundingClientRect !== 'function') {
			return { x: 0, y: 0 };
		}
		const rect = this.rootEl.getBoundingClientRect() as {
			x?: number;
			y?: number;
			left?: number;
			top?: number;
		};
		const x =
			typeof rect.x === 'number' && Number.isFinite(rect.x)
				? rect.x
				: typeof rect.left === 'number' && Number.isFinite(rect.left)
					? rect.left
					: 0;
		const y =
			typeof rect.y === 'number' && Number.isFinite(rect.y)
				? rect.y
				: typeof rect.top === 'number' && Number.isFinite(rect.top)
					? rect.top
					: 0;
		return { x, y };
	}

	private isLayoutMeasurableNode(
		nodeId: number,
		node: HostDOMNodeLike | undefined,
	): boolean {
		if (!node || node.nodeType !== 1) return false;
		if (this.inertNodeIds.has(nodeId)) return false;
		const tag = this.nodeTagNames.get(nodeId);
		if (tag && NON_LAYOUT_TAGS.has(tag)) return false;
		return true;
	}

	private syncDirtyLayouts(force = false): void {
		if (this.renderBlocked) return;
		if (!force && this.layoutSyncRanThisFrame) {
			this.layoutSyncDeferred = true;
			return;
		}
		if (this.removedLayoutNodeIds.size > 0) {
			for (const removedId of this.removedLayoutNodeIds) {
				this.geometryCache?.clearGeometry(removedId);
				this.lastLayoutMetrics.delete(removedId);
			}
			this.removedLayoutNodeIds.clear();
		}

		if (
			this.dirtyLayoutNodeIds.size === 0 &&
			this.observedLayoutNodeIds.size === 0 &&
			this.priorityLayoutNodeIds.size === 0
		) {
			return;
		}

		this.layoutSyncRanThisFrame = true;
		if (this.layoutSyncThrottleFrameId === null && !this.disposed) {
			this.layoutSyncThrottleFrameId = this.scheduleFrame(
				this.onLayoutSyncThrottleFrame,
			);
		}

		const hasRect = typeof this.rootEl.getBoundingClientRect === 'function';
		const needEntries = Boolean(this.onLayoutSync && hasRect);
		const entries: LayoutSyncEntry[] = [];
		const { x: originX, y: originY } = hasRect
			? this.getRootOrigin()
			: { x: 0, y: 0 };

		const measureId = (nodeId: number): boolean => {
			if (nodeId <= 0) return false;
			const node = this.getNode(nodeId);
			if (!this.isLayoutMeasurableNode(nodeId, node)) return false;
			if (
				!node!.parentNode ||
				(node as { isConnected?: boolean }).isConnected === false
			) {
				this.geometryCache?.clearGeometry(nodeId);
				this.lastLayoutMetrics.delete(nodeId);
				return false;
			}
			if (!hasRect) return false;
			const el = node as HostDOMElementLike & {
				offsetTop?: number;
				offsetLeft?: number;
				offsetParent?: unknown;
				scrollWidth?: number;
				scrollHeight?: number;
				clientWidth?: number;
				clientHeight?: number;
			};
			if (typeof el.getBoundingClientRect !== 'function') return false;
			const rect = el.getBoundingClientRect() as {
				x?: number;
				y?: number;
				left?: number;
				top?: number;
				width: number;
				height: number;
			};
			const rawX =
				typeof rect.x === 'number' && Number.isFinite(rect.x)
					? rect.x
					: typeof rect.left === 'number' && Number.isFinite(rect.left)
						? rect.left
						: 0;
			const rawY =
				typeof rect.y === 'number' && Number.isFinite(rect.y)
					? rect.y
					: typeof rect.top === 'number' && Number.isFinite(rect.top)
						? rect.top
						: 0;
			const relX = rawX - originX;
			const relY = rawY - originY;
			const isHtmlRoot = this.rootRoles.get(nodeId) === this.htmlClass;
			const rootMetrics = this.rootEl as unknown as {
				scrollTop?: number;
				scrollLeft?: number;
				scrollWidth?: number;
				scrollHeight?: number;
				clientWidth?: number;
				clientHeight?: number;
			};
			const scrollTop = isHtmlRoot
				? (rootMetrics.scrollTop ?? el.scrollTop ?? 0)
				: (el.scrollTop ?? 0);
			const scrollLeft = isHtmlRoot
				? (rootMetrics.scrollLeft ?? el.scrollLeft ?? 0)
				: (el.scrollLeft ?? 0);
			const clientWidth = isHtmlRoot
				? rootMetrics.clientWidth && rootMetrics.clientWidth > 0
					? rootMetrics.clientWidth
					: (el.clientWidth ?? rect.width)
				: (el.clientWidth ?? rect.width);
			const clientHeight = isHtmlRoot
				? rootMetrics.clientHeight && rootMetrics.clientHeight > 0
					? rootMetrics.clientHeight
					: (el.clientHeight ?? rect.height)
				: (el.clientHeight ?? rect.height);
			const scrollWidth = isHtmlRoot
				? Math.max(
						el.scrollWidth ?? 0,
						rootMetrics.scrollWidth ?? 0,
						clientWidth,
					)
				: (el.scrollWidth ?? el.clientWidth ?? rect.width);
			const scrollHeight = isHtmlRoot
				? Math.max(
						el.scrollHeight ?? 0,
						rootMetrics.scrollHeight ?? 0,
						clientHeight,
					)
				: (el.scrollHeight ?? el.clientHeight ?? rect.height);
			const offsetTop =
				typeof el.offsetTop === 'number' && Number.isFinite(el.offsetTop)
					? el.offsetTop
					: 0;
			const offsetLeft =
				typeof el.offsetLeft === 'number' && Number.isFinite(el.offsetLeft)
					? el.offsetLeft
					: 0;
			const offsetParentNodeId = this.resolveOffsetParentNodeId(el, isHtmlRoot);
			const prev = this.lastLayoutMetrics.get(nodeId);
			if (
				prev &&
				prev.x === relX &&
				prev.y === relY &&
				prev.width === rect.width &&
				prev.height === rect.height &&
				prev.scrollTop === scrollTop &&
				prev.scrollLeft === scrollLeft &&
				prev.offsetTop === offsetTop &&
				prev.offsetLeft === offsetLeft &&
				prev.offsetParentNodeId === offsetParentNodeId &&
				prev.scrollWidth === scrollWidth &&
				prev.scrollHeight === scrollHeight &&
				prev.clientWidth === clientWidth &&
				prev.clientHeight === clientHeight
			) {
				return true;
			}
			const nextEntry: LayoutSyncEntry = {
				nodeId,
				x: relX,
				y: relY,
				width: rect.width,
				height: rect.height,
				scrollTop,
				scrollLeft,
				offsetTop,
				offsetLeft,
				offsetParentNodeId,
				scrollWidth,
				scrollHeight,
				clientWidth,
				clientHeight,
			};
			this.lastLayoutMetrics.set(nodeId, nextEntry);
			if (this.geometryCache) {
				this.geometryCache.writeGeometry(nodeId, {
					x: relX,
					y: relY,
					width: rect.width,
					height: rect.height,
					scrollTop,
					scrollLeft,
				});
			}
			if (needEntries) {
				entries.push(nextEntry);
			}
			return true;
		};

		let measuredPriorityIds: Set<number> | null = null;
		let singleMeasuredPid = -1;
		const hasMeasuredPid = (id: number): boolean =>
			id === singleMeasuredPid ||
			(measuredPriorityIds !== null && measuredPriorityIds.has(id));
		const addMeasuredPid = (id: number): void => {
			if (measuredPriorityIds !== null) {
				measuredPriorityIds.add(id);
			} else if (singleMeasuredPid === -1) {
				singleMeasuredPid = id;
			} else if (singleMeasuredPid !== id) {
				measuredPriorityIds = new Set<number>([singleMeasuredPid, id]);
				singleMeasuredPid = -1;
			}
		};
		const hasAnyMeasuredPid = (): boolean =>
			singleMeasuredPid !== -1 ||
			(measuredPriorityIds !== null && measuredPriorityIds.size > 0);
		const prioritySize = this.priorityLayoutNodeIds.size;
		if (prioritySize === 1) {
			const pid = this.priorityLayoutNodeIds.values().next().value!;
			this.priorityLayoutNodeIds.clear();
			addMeasuredPid(pid);
			this.dirtyLayoutNodeIds.delete(pid);
			measureId(pid);
		} else if (prioritySize > 1) {
			const priorityBatch = this.priorityLayoutNodeIds;
			this.priorityLayoutNodeIds = this.priorityLayoutNodeIdsSpare;
			this.priorityLayoutNodeIdsSpare = priorityBatch;
			for (const pid of priorityBatch) {
				addMeasuredPid(pid);
				this.dirtyLayoutNodeIds.delete(pid);
				measureId(pid);
			}
			priorityBatch.clear();
		}

		if (this.observedLayoutNodeIds.size > MAX_OBSERVED_LAYOUT_READS_PER_FRAME) {
			let ids = this.observedLayoutIdsArray;
			if (ids === null) {
				ids = Array.from(this.observedLayoutNodeIds);
				this.observedLayoutIdsArray = ids;
			}
			const total = ids.length;
			const start = this.observedLayoutCursor % total;
			const count = Math.min(
				MAX_OBSERVED_LAYOUT_READS_PER_FRAME,
				total - start,
			);
			for (let i = 0; i < count; i++) {
				const id = ids[start + i];
				if (!hasMeasuredPid(id)) {
					measureId(id);
				}
			}
			const nextIdx = start + count;
			this.observedLayoutCursor = nextIdx >= total ? 0 : nextIdx;
			if (this.observedLayoutCursor !== 0) {
				this.layoutSyncDeferred = true;
			}
		} else {
			for (const nodeId of this.observedLayoutNodeIds) {
				if (!hasMeasuredPid(nodeId)) {
					measureId(nodeId);
				}
			}
			this.observedLayoutCursor = 0;
		}
		{
			let count = 0;
			// Prioritize active media elements and up to 8 ancestor containers
			// (video -> .html5-video-container -> #shorts-player -> #container ->
			// ytd-player -> #player-container -> #short-video-container ->
			// ytd-reel-video-renderer) so YouTube Shorts always receives real
			// #shorts-player dimensions on SPA reparenting or Next Short nav.
			if (
				this.mediaNodeIds.size > 0 &&
				(this.dirtyLayoutNodeIds.size > 0 || hasAnyMeasuredPid())
			) {
				const priorityIds: number[] = [];
				for (const mediaId of this.mediaNodeIds) {
					const mediaNode = this.getNode(mediaId);
					if (!mediaNode) continue;
					const chain: number[] = [];
					let anyDirty =
						this.dirtyLayoutNodeIds.has(mediaId) || hasMeasuredPid(mediaId);
					let cur: HostDOMNodeLike | null = mediaNode.parentNode;
					for (let depth = 0; depth < 12 && cur; depth++) {
						const ancId = this.nodeIds.get(cur);
						if (ancId !== undefined && ancId > 0) {
							chain.push(ancId);
							if (
								!anyDirty &&
								(this.dirtyLayoutNodeIds.has(ancId) || hasMeasuredPid(ancId))
							) {
								anyDirty = true;
							}
						}
						cur =
							cur.parentNode ??
							(cur as unknown as { host?: HostDOMNodeLike }).host ??
							null;
					}
					if (!anyDirty) continue;
					if (!hasMeasuredPid(mediaId)) {
						priorityIds.push(mediaId);
					}
					for (const ancId of chain) {
						if (!hasMeasuredPid(ancId)) {
							priorityIds.push(ancId);
						}
					}
				}
				for (const nodeId of priorityIds) {
					if (hasMeasuredPid(nodeId)) continue;
					addMeasuredPid(nodeId);
					this.dirtyLayoutNodeIds.delete(nodeId);
					if (measureId(nodeId)) {
						count++;
					}
				}
			}
			for (const nodeId of this.dirtyLayoutNodeIds) {
				if (this.observedLayoutNodeIds.has(nodeId)) {
					this.dirtyLayoutNodeIds.delete(nodeId);
					continue;
				}
				const maxEagerReads = this.syncLayoutActive
					? MAX_EAGER_LAYOUT_READS_WITH_SAB
					: MAX_EAGER_LAYOUT_READS_NO_SAB;
				if (count >= maxEagerReads) break;
				this.dirtyLayoutNodeIds.delete(nodeId);
				if (measureId(nodeId)) {
					count++;
				}
			}
			if (this.dirtyLayoutNodeIds.size > 0) {
				this.layoutSyncDeferred = true;
			}
		}

		if (needEntries && entries.length > 0) {
			this.onLayoutSync!(entries);
		}
		if (this.layoutSyncDeferred && !this.disposed && !this.renderBlocked) {
			this.scheduleFlush();
		}
	}

	private syncGeometryCache(): void {
		if (!this.geometryCache) return;
		this.syncDirtyLayouts();
	}

	private emitLayoutSync(): void {
		if (
			!this.onLayoutSync ||
			typeof this.rootEl.getBoundingClientRect !== 'function'
		) {
			return;
		}
		this.syncDirtyLayouts();
	}

	private findNodeId(start: unknown): number {
		if (start === this.rootEl) return 0;
		let cur: any = start;
		while (cur) {
			const mapped = this.nodeIds.get(cur);
			if (mapped !== undefined) {
				return mapped;
			}
			if (typeof cur.getAttribute === 'function') {
				const attr = cur.getAttribute(this.nodeIdAttr);
				if (attr !== null) {
					const len = attr.length;
					let parsed: number;
					if (len === 1) {
						const c0 = attr.charCodeAt(0);
						parsed = c0 >= 48 && c0 <= 57 ? c0 - 48 : Number.NaN;
					} else {
						parsed = Number.parseInt(attr, 10);
					}
					if (Number.isSafeInteger(parsed) && parsed >= 0) {
						return parsed;
					}
				}
			}
			cur = cur.parentNode ?? cur.host ?? null;
		}
		return -1;
	}

	private dispatchForwardedEvent(forwarded: ForwardedViewportEvent): void {
		if (this.disposed) return;
		if (this.onEvent) {
			this.onEvent(forwarded);
		}

		if (this.virtualDocument && !this.virtualDocument.isDisposed) {
			const vNode = this.virtualDocument.getNodeById(forwarded.nodeId);
			if (vNode) {
				const vEvent =
					forwarded.key !== undefined ||
					forwarded.keyCode !== undefined ||
					forwarded.clientX !== undefined ||
					forwarded.movementX !== undefined ||
					forwarded.movementY !== undefined ||
					forwarded.value !== undefined ||
					forwarded.checked !== undefined
						? new VirtualCustomEvent(forwarded.type, {
								bubbles: forwarded.bubbles,
								cancelable: forwarded.cancelable,
								composed: true,
								detail: forwarded,
							})
						: new VirtualEvent(forwarded.type, {
								bubbles: forwarded.bubbles,
								cancelable: forwarded.cancelable,
								composed: true,
							});
				vNode.dispatchEvent(vEvent);
			}
		}
	}

	private scheduleMoveFlush(): void {
		if (this.pendingMoveFrameId !== null || this.disposed) return;
		this.pendingMoveFrameId = this.scheduleFrame(this.onScheduledMoveFrame);
	}

	private flushPendingMoveEvents(): void {
		this.cachedMoveOrigin = null;
		if (this.pendingMoveFrameId !== null) {
			this.cancelFrame(this.pendingMoveFrameId);
			this.pendingMoveFrameId = null;
		}
		if (this.disposed || this.pendingMoveEvents.size === 0) {
			this.pendingMoveEvents.clear();
			return;
		}
		const mm = this.pendingMoveEvents.get('mousemove');
		const pm = this.pendingMoveEvents.get('pointermove');
		const pru = this.pendingMoveEvents.get('pointerrawupdate');
		this.pendingMoveEvents.clear();
		if (pru) {
			this.dispatchForwardedEvent(pru);
		} else if (
			mm &&
			!this.observedNativePointerRawUpdate &&
			this.isPointerLockActive() &&
			((typeof mm.movementX === 'number' && mm.movementX !== 0) ||
				(typeof mm.movementY === 'number' && mm.movementY !== 0))
		) {
			this.dispatchForwardedEvent({
				...mm,
				type: 'pointerrawupdate',
				cancelable: false,
			});
		}
		if (mm) this.dispatchForwardedEvent(mm);
		if (pm) this.dispatchForwardedEvent(pm);
	}

	private shouldPreventNativeNavigation(
		type: string,
		rawEvent: any,
		rawTarget: any,
	): boolean {
		if (type === 'submit') return true;
		if (type === 'mousedown') {
			// Preserve focus on an active <input>/<textarea> when clicking a
			// dropdown/autocomplete option (e.g. Google Search ul[role="listbox"]
			// / li[role="option"]) so the host browser does not blur the input
			// before the worker's click handler selects the suggestion.
			if (
				this.hasFocusedEditableInShadow() &&
				this.isDropdownOptionTarget(rawTarget)
			) {
				return true;
			}
			return false;
		}
		if (type === 'keydown') {
			const isEnter =
				(rawEvent?.key === 'Enter' ||
					rawEvent?.code === 'Enter' ||
					rawEvent?.code === 'NumpadEnter' ||
					rawEvent?.keyCode === 13 ||
					rawEvent?.which === 13) &&
				!rawEvent?.shiftKey &&
				!rawEvent?.isComposing;
			if (isEnter && rawTarget && rawTarget.nodeType === 1) {
				const mappedId = this.nodeIds.get(rawTarget);
				const tag = (
					(typeof rawTarget.tagName === 'string' && rawTarget.tagName) ||
					(typeof rawTarget.localName === 'string' && rawTarget.localName) ||
					(mappedId !== undefined
						? (this.nodeTagNames.get(mappedId) ?? '')
						: '')
				).toLowerCase();
				if (
					tag === 'textarea' &&
					typeof rawTarget.getAttribute === 'function'
				) {
					const rows = (rawTarget.getAttribute('rows') ?? '').trim();
					const role = (rawTarget.getAttribute('role') ?? '')
						.trim()
						.toLowerCase();
					const enterKeyHint = (rawTarget.getAttribute('enterkeyhint') ?? '')
						.trim()
						.toLowerCase();
					const name = (rawTarget.getAttribute('name') ?? '')
						.trim()
						.toLowerCase();
					const id = (rawTarget.getAttribute('id') ?? '').trim().toLowerCase();
					const attrType = (rawTarget.getAttribute('type') ?? '')
						.trim()
						.toLowerCase();
					if (
						rows === '1' ||
						role === 'combobox' ||
						role === 'searchbox' ||
						enterKeyHint === 'search' ||
						enterKeyHint === 'go' ||
						enterKeyHint === 'send' ||
						name === 'q' ||
						id === 'sb_form_q' ||
						attrType === 'search'
					) {
						return true;
					}
				}
			}
			return false;
		}
		if (type !== 'click' && type !== 'auxclick') return false;

		const ancestors: any[] = [];
		if (typeof rawEvent?.composedPath === 'function') {
			try {
				const path = rawEvent.composedPath();
				if (Array.isArray(path)) {
					for (let i = 0; i < path.length; i++) {
						const entry = path[i];
						if (
							entry === this.shadowRoot ||
							entry === this.hostEl ||
							entry === this.hostDoc
						) {
							break;
						}
						if (entry && entry.nodeType === 1) {
							ancestors.push(entry);
						}
					}
				}
			} catch {
				// Fall back to parentNode traversal below.
			}
		}
		if (ancestors.length === 0) {
			let cur: any = rawTarget;
			while (
				cur &&
				cur !== this.shadowRoot &&
				cur !== this.hostEl &&
				cur !== this.hostDoc
			) {
				if (cur.nodeType === 1) {
					ancestors.push(cur);
				}
				cur = cur.parentNode ?? cur.host ?? null;
			}
		}

		let sawSubmitControl = false;
		for (let i = 0; i < ancestors.length; i++) {
			const el = ancestors[i];
			const mappedId = this.nodeIds.get(el);
			const tag = (
				(typeof el.tagName === 'string' && el.tagName) ||
				(typeof el.localName === 'string' && el.localName) ||
				(mappedId !== undefined ? (this.nodeTagNames.get(mappedId) ?? '') : '')
			).toLowerCase();

			if (tag === 'summary') {
				return true;
			}
			const hasPopoverTarget =
				typeof el.hasAttribute === 'function'
					? el.hasAttribute('popovertarget')
					: typeof el.getAttribute === 'function' &&
						el.getAttribute('popovertarget') !== null;
			if (hasPopoverTarget) {
				return true;
			}
			if (tag === 'a' || tag === 'area') {
				const hasHref =
					typeof el.hasAttribute === 'function'
						? el.hasAttribute('href')
						: typeof el.getAttribute === 'function' &&
							el.getAttribute('href') !== null;
				if (hasHref) return true;
			} else if (tag === 'button') {
				const rawType =
					typeof el.getAttribute === 'function'
						? el.getAttribute('type')
						: typeof el.type === 'string'
							? el.type
							: null;
				let isBtnSubmit =
					rawType === null || rawType === '' || rawType === 'submit';
				if (!isBtnSubmit && rawType !== null) {
					let s = 0;
					let e = rawType.length;
					while (s < e && rawType.charCodeAt(s) <= 32) s++;
					while (e > s && rawType.charCodeAt(e - 1) <= 32) e--;
					const span = e - s;
					if (span === 0) isBtnSubmit = true;
					else if (span === 6)
						isBtnSubmit =
							(rawType.charCodeAt(s) | 32) === 115 &&
							(rawType.charCodeAt(s + 1) | 32) === 117 &&
							(rawType.charCodeAt(s + 2) | 32) === 98 &&
							(rawType.charCodeAt(s + 3) | 32) === 109 &&
							(rawType.charCodeAt(s + 4) | 32) === 105 &&
							(rawType.charCodeAt(s + 5) | 32) === 116;
				}
				if (isBtnSubmit) {
					sawSubmitControl = true;
					const hasFormAttr =
						typeof el.hasAttribute === 'function'
							? el.hasAttribute('form')
							: typeof el.getAttribute === 'function' &&
								el.getAttribute('form') !== null;
					if (hasFormAttr) return true;
				}
			} else if (tag === 'input') {
				const rawType =
					typeof el.getAttribute === 'function'
						? el.getAttribute('type')
						: typeof el.type === 'string'
							? el.type
							: null;
				let isInpSubmit = rawType === 'submit' || rawType === 'image';
				if (!isInpSubmit && rawType !== null && rawType.length >= 5) {
					let s = 0;
					let e = rawType.length;
					while (s < e && rawType.charCodeAt(s) <= 32) s++;
					while (e > s && rawType.charCodeAt(e - 1) <= 32) e--;
					const span = e - s;
					if (span === 6)
						isInpSubmit =
							(rawType.charCodeAt(s) | 32) === 115 &&
							(rawType.charCodeAt(s + 1) | 32) === 117 &&
							(rawType.charCodeAt(s + 2) | 32) === 98 &&
							(rawType.charCodeAt(s + 3) | 32) === 109 &&
							(rawType.charCodeAt(s + 4) | 32) === 105 &&
							(rawType.charCodeAt(s + 5) | 32) === 116;
					else if (span === 5)
						isInpSubmit =
							(rawType.charCodeAt(s) | 32) === 105 &&
							(rawType.charCodeAt(s + 1) | 32) === 109 &&
							(rawType.charCodeAt(s + 2) | 32) === 97 &&
							(rawType.charCodeAt(s + 3) | 32) === 103 &&
							(rawType.charCodeAt(s + 4) | 32) === 101;
				}
				if (isInpSubmit) {
					sawSubmitControl = true;
					const hasFormAttr =
						typeof el.hasAttribute === 'function'
							? el.hasAttribute('form')
							: typeof el.getAttribute === 'function' &&
								el.getAttribute('form') !== null;
					if (hasFormAttr) return true;
				}
			} else if (tag === 'form' && sawSubmitControl) {
				return true;
			}
		}
		return false;
	}

	private isHostEventInsideViewport(rawEvent: any): boolean {
		if (!rawEvent) return false;
		if (typeof rawEvent.composedPath === 'function') {
			try {
				const path = rawEvent.composedPath();
				if (Array.isArray(path)) {
					for (let i = 0; i < path.length; i++) {
						const item = path[i];
						if (
							item === this.shadowRoot ||
							item === this.rootEl ||
							item === (this.hostEl as unknown)
						) {
							return true;
						}
					}
				}
			} catch {
				// Ignore composedPath errors in synthetic environments.
			}
		}
		const target = rawEvent.target ?? null;
		if (
			target === this.shadowRoot ||
			target === this.rootEl ||
			target === (this.hostEl as unknown)
		) {
			return true;
		}
		if (target && this.findNodeId(target) >= 0) {
			return true;
		}
		return false;
	}

	private isHostEditableElement(el: any): boolean {
		if (!el || typeof el !== 'object') return false;
		if (
			el === this.rootEl ||
			el === (this.hostEl as unknown) ||
			this.findNodeId(el) >= 0
		) {
			return false;
		}
		if (el.isContentEditable === true) return true;
		const tag = (
			(typeof el.tagName === 'string' && el.tagName) ||
			(typeof el.localName === 'string' && el.localName) ||
			''
		).toLowerCase();
		return tag === 'input' || tag === 'textarea' || tag === 'select';
	}

	private isHostViewportVisible(): boolean {
		const host = this.hostEl as unknown as {
			isConnected?: boolean;
			hidden?: boolean;
			style?: { display?: string; visibility?: string };
		};
		if (host.isConnected === false) return false;
		if (host.hidden === true) return false;
		if (host.style?.display === 'none' || host.style?.visibility === 'hidden') {
			return false;
		}
		return true;
	}

	private isPointerLockActive(): boolean {
		return this.getActivePointerLockNodeId() !== null;
	}

	private getActivePointerLockNodeId(): number | null {
		const shadowDocOrRoot = this.shadowRoot as unknown as {
			pointerLockElement?: HostDOMNodeLike | null;
		};
		const hostDocRef = this.hostDoc as unknown as {
			pointerLockElement?: HostDOMNodeLike | null;
		};
		const lockEl =
			shadowDocOrRoot.pointerLockElement ??
			hostDocRef.pointerLockElement ??
			null;
		if (!lockEl) return null;
		const mapped = this.nodeIds.get(lockEl);
		if (mapped !== undefined) return mapped;
		if (lockEl === (this.hostEl as unknown) || lockEl === this.rootEl) {
			return this.lastRequestedPointerLockNodeId ?? 0;
		}
		return null;
	}

	private focusElementSafe(el: unknown): void {
		const focusable = el as {
			focus?: (opts?: { preventScroll?: boolean }) => void;
		} | null;
		if (!focusable || typeof focusable.focus !== 'function') return;
		try {
			focusable.focus({ preventScroll: true });
		} catch {
			try {
				focusable.focus();
			} catch {
				// Ignore focus errors in synthetic environments.
			}
		}
	}

	private isEditableShadowElement(el: any): boolean {
		if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
		if (el.isContentEditable === true) return true;
		const mappedId = this.nodeIds.get(el);
		const tag = (
			(typeof el.tagName === 'string' && el.tagName) ||
			(typeof el.localName === 'string' && el.localName) ||
			(mappedId !== undefined ? (this.nodeTagNames.get(mappedId) ?? '') : '')
		).toLowerCase();
		return tag === 'input' || tag === 'textarea';
	}

	private isNodeFocusedEditable(nodeId: number, node: any): boolean {
		if (!this.isEditableShadowElement(node)) return false;
		const active = this.getDeepShadowActiveElement();
		if (active === node) return true;
		if (
			(active === null || active === undefined) &&
			this.lastFocusedNodeId === nodeId
		) {
			return true;
		}
		return false;
	}

	private hasFocusedEditableInShadow(): boolean {
		const active = this.getDeepShadowActiveElement();
		if (active) {
			return this.isEditableShadowElement(active);
		}
		if (this.lastFocusedNodeId !== null) {
			const lastNode = this.getNode(this.lastFocusedNodeId);
			return this.isEditableShadowElement(lastNode);
		}
		return false;
	}

	private isDropdownOptionTarget(rawTarget: any): boolean {
		let cur: any = rawTarget;
		while (cur && cur !== this.shadowRoot && cur !== this.rootEl) {
			if (cur.nodeType === 1) {
				const mappedId = this.nodeIds.get(cur);
				const tag = (
					(typeof cur.tagName === 'string' && cur.tagName) ||
					(typeof cur.localName === 'string' && cur.localName) ||
					(mappedId !== undefined
						? (this.nodeTagNames.get(mappedId) ?? '')
						: '')
				).toLowerCase();
				if (tag === 'input' || tag === 'textarea' || tag === 'select') {
					return false;
				}
				if (typeof cur.getAttribute === 'function') {
					const rawRole = cur.getAttribute('role');
					if (rawRole) {
						const role =
							rawRole === 'option' ||
							rawRole === 'listbox' ||
							rawRole === 'menuitem' ||
							rawRole === 'menuitemcheckbox' ||
							rawRole === 'menuitemradio' ||
							rawRole === 'treeitem'
								? rawRole
								: rawRole.trim().toLowerCase();
						if (
							role === 'option' ||
							role === 'listbox' ||
							role === 'menuitem' ||
							role === 'menuitemcheckbox' ||
							role === 'menuitemradio' ||
							role === 'treeitem'
						) {
							return true;
						}
					}
					if (cur.getAttribute('aria-selected') !== null) {
						return true;
					}
				}
			}
			cur = cur.parentNode ?? cur.host ?? null;
		}
		return false;
	}

	private ensureShadowTargetFocusable(rawTarget: any, nodeId: number): void {
		if (
			this.hasFocusedEditableInShadow() &&
			this.isDropdownOptionTarget(rawTarget)
		) {
			return;
		}
		let cur: any = rawTarget;
		let canvasEl: any = null;
		let skipRootFocus = false;
		while (cur && cur !== this.shadowRoot && cur !== this.rootEl) {
			if (cur.nodeType === 1) {
				const mappedId = this.nodeIds.get(cur);
				const tag = (
					(typeof cur.tagName === 'string' && cur.tagName) ||
					(typeof cur.localName === 'string' && cur.localName) ||
					(mappedId !== undefined
						? (this.nodeTagNames.get(mappedId) ?? '')
						: '')
				).toLowerCase();
				const hasGetAttr = typeof cur.getAttribute === 'function';
				if (
					tag === 'input' ||
					tag === 'textarea' ||
					tag === 'select' ||
					tag === 'button' ||
					(tag === 'a' && hasGetAttr && cur.getAttribute('href') !== null) ||
					cur.isContentEditable === true ||
					(hasGetAttr && cur.getAttribute('tabindex') !== null)
				) {
					return;
				}
				if (!skipRootFocus && hasGetAttr) {
					const rawRole = cur.getAttribute('role');
					if (rawRole) {
						const role =
							rawRole === 'button' ||
							rawRole === 'tab' ||
							rawRole === 'switch' ||
							rawRole === 'combobox'
								? rawRole
								: rawRole.trim().toLowerCase();
						if (
							role === 'button' ||
							role === 'tab' ||
							role === 'switch' ||
							role === 'combobox'
						) {
							skipRootFocus = true;
						}
					}
					if (
						!skipRootFocus &&
						(cur.getAttribute('aria-haspopup') !== null ||
							cur.getAttribute('aria-expanded') !== null ||
							cur.getAttribute('jsaction') !== null)
					) {
						skipRootFocus = true;
					}
				}
				if (tag === 'canvas' && !canvasEl) {
					canvasEl = cur;
				}
			}
			cur = cur.parentNode ?? cur.host ?? null;
		}
		if (canvasEl) {
			if (
				typeof canvasEl.getAttribute !== 'function' ||
				canvasEl.getAttribute('tabindex') === null
			) {
				if (typeof canvasEl.setAttribute === 'function') {
					canvasEl.setAttribute('tabindex', '0');
				}
				try {
					canvasEl.tabIndex = 0;
				} catch {
					// Ignore read-only tabIndex in synthetic environments.
				}
			}
			this.focusElementSafe(canvasEl);
			if (nodeId >= 0) {
				this.lastFocusedNodeId = nodeId;
			}
			return;
		}
		if (skipRootFocus) return;
		this.focusElementSafe(this.rootEl);
	}

	private buildForwardedKeyEvent(
		type: string,
		nodeId: number,
		rawEvent: any,
	): ForwardedViewportEvent {
		const forwarded: ForwardedViewportEvent = {
			type,
			nodeId,
			bubbles: Boolean(rawEvent?.bubbles ?? true),
			cancelable: Boolean(rawEvent?.cancelable ?? true),
			key: typeof rawEvent?.key === 'string' ? rawEvent.key : undefined,
		};
		if (typeof rawEvent?.code === 'string') forwarded.code = rawEvent.code;
		if (Number.isFinite(rawEvent?.keyCode)) {
			forwarded.keyCode = rawEvent.keyCode;
		}
		if (Number.isFinite(rawEvent?.charCode)) {
			forwarded.charCode = rawEvent.charCode;
		}
		if (Number.isFinite(rawEvent?.which)) {
			forwarded.which = rawEvent.which;
		}
		if (Number.isFinite(rawEvent?.location)) {
			forwarded.location = rawEvent.location;
		}
		if (typeof rawEvent?.repeat === 'boolean') {
			forwarded.repeat = rawEvent.repeat;
		}
		if (typeof rawEvent?.isComposing === 'boolean') {
			forwarded.isComposing = rawEvent.isComposing;
		}
		if (typeof rawEvent?.ctrlKey === 'boolean') {
			forwarded.ctrlKey = rawEvent.ctrlKey;
		}
		if (typeof rawEvent?.shiftKey === 'boolean') {
			forwarded.shiftKey = rawEvent.shiftKey;
		}
		if (typeof rawEvent?.altKey === 'boolean') {
			forwarded.altKey = rawEvent.altKey;
		}
		if (typeof rawEvent?.metaKey === 'boolean') {
			forwarded.metaKey = rawEvent.metaKey;
		}
		return forwarded;
	}

	private extractMoveDeltas(
		type: 'mousemove' | 'pointermove' | 'pointerrawupdate',
		rawEvent: any,
	): { movementX: number | undefined; movementY: number | undefined } {
		const topX = Number.isFinite(rawEvent?.movementX)
			? rawEvent.movementX
			: undefined;
		const topY = Number.isFinite(rawEvent?.movementY)
			? rawEvent.movementY
			: undefined;
		if (
			type === 'pointerrawupdate' &&
			typeof rawEvent?.getCoalescedEvents === 'function'
		) {
			try {
				const coalesced = rawEvent.getCoalescedEvents();
				if (Array.isArray(coalesced) && coalesced.length > 0) {
					let sumX = 0;
					let sumY = 0;
					let hasX = false;
					let hasY = false;
					for (let i = 0; i < coalesced.length; i++) {
						const item = coalesced[i];
						if (Number.isFinite(item?.movementX)) {
							sumX += item.movementX;
							hasX = true;
						}
						if (Number.isFinite(item?.movementY)) {
							sumY += item.movementY;
							hasY = true;
						}
					}
					if ((hasX && sumX !== 0) || (hasY && sumY !== 0)) {
						this.observedNativePointerRawUpdate = true;
						return {
							movementX:
								hasX && sumX !== 0 ? sumX : (topX ?? (hasX ? 0 : undefined)),
							movementY:
								hasY && sumY !== 0 ? sumY : (topY ?? (hasY ? 0 : undefined)),
						};
					}
				}
			} catch {
				// Fall back to top-level movementX/movementY.
			}
		}
		if (
			type === 'pointerrawupdate' &&
			((topX !== undefined && topX !== 0) || (topY !== undefined && topY !== 0))
		) {
			this.observedNativePointerRawUpdate = true;
		}
		return {
			movementX: topX,
			movementY: topY,
		};
	}

	private enqueueMoveEvent(
		type: 'mousemove' | 'pointermove' | 'pointerrawupdate',
		nodeId: number,
		rawEvent: any,
	): void {
		const isPointer = type.startsWith('pointer');
		const incomingPointerId =
			isPointer && Number.isFinite(rawEvent?.pointerId)
				? Math.trunc(rawEvent.pointerId)
				: undefined;
		const { movementX, movementY } = this.extractMoveDeltas(type, rawEvent);
		const prev = this.pendingMoveEvents.get(type);
		if (prev) {
			const samePointer =
				!isPointer ||
				incomingPointerId === undefined ||
				prev.pointerId === undefined ||
				prev.pointerId === incomingPointerId;
			prev.nodeId = nodeId;
			const origin =
				this.cachedMoveOrigin ?? (this.cachedMoveOrigin = this.getRootOrigin());
			if (Number.isFinite(rawEvent?.clientX)) {
				prev.clientX = rawEvent.clientX - origin.x;
			}
			if (Number.isFinite(rawEvent?.clientY)) {
				prev.clientY = rawEvent.clientY - origin.y;
			}
			if (Number.isFinite(rawEvent?.screenX)) prev.screenX = rawEvent.screenX;
			if (Number.isFinite(rawEvent?.screenY)) prev.screenY = rawEvent.screenY;
			if (Number.isFinite(rawEvent?.pageX)) {
				prev.pageX = rawEvent.pageX - origin.x;
			}
			if (Number.isFinite(rawEvent?.pageY)) {
				prev.pageY = rawEvent.pageY - origin.y;
			}
			if (movementX !== undefined) {
				prev.movementX = samePointer
					? (prev.movementX ?? 0) + movementX
					: movementX;
			} else if (!samePointer) {
				prev.movementX = undefined;
			}
			if (movementY !== undefined) {
				prev.movementY = samePointer
					? (prev.movementY ?? 0) + movementY
					: movementY;
			} else if (!samePointer) {
				prev.movementY = undefined;
			}
			if (Number.isFinite(rawEvent?.button)) prev.button = rawEvent.button;
			if (Number.isFinite(rawEvent?.buttons)) prev.buttons = rawEvent.buttons;
			if (isPointer) {
				if (incomingPointerId !== undefined) {
					prev.pointerId = incomingPointerId;
				}
				if (typeof rawEvent?.pointerType === 'string') {
					prev.pointerType = rawEvent.pointerType;
				}
				if (typeof rawEvent?.isPrimary === 'boolean') {
					prev.isPrimary = rawEvent.isPrimary;
				}
				if (Number.isFinite(rawEvent?.pressure)) {
					prev.pressure = rawEvent.pressure;
				}
			}
			if (typeof rawEvent?.ctrlKey === 'boolean') {
				prev.ctrlKey = rawEvent.ctrlKey;
			}
			if (typeof rawEvent?.shiftKey === 'boolean') {
				prev.shiftKey = rawEvent.shiftKey;
			}
			if (typeof rawEvent?.altKey === 'boolean') prev.altKey = rawEvent.altKey;
			if (typeof rawEvent?.metaKey === 'boolean') {
				prev.metaKey = rawEvent.metaKey;
			}
		} else {
			const forwarded: ForwardedViewportEvent = {
				type,
				nodeId,
				bubbles: Boolean(rawEvent?.bubbles ?? true),
				cancelable: Boolean(
					rawEvent?.cancelable ?? type !== 'pointerrawupdate',
				),
			};
			const origin =
				this.cachedMoveOrigin ?? (this.cachedMoveOrigin = this.getRootOrigin());
			if (Number.isFinite(rawEvent?.clientX)) {
				forwarded.clientX = rawEvent.clientX - origin.x;
			}
			if (Number.isFinite(rawEvent?.clientY)) {
				forwarded.clientY = rawEvent.clientY - origin.y;
			}
			if (Number.isFinite(rawEvent?.screenX)) {
				forwarded.screenX = rawEvent.screenX;
			}
			if (Number.isFinite(rawEvent?.screenY)) {
				forwarded.screenY = rawEvent.screenY;
			}
			if (Number.isFinite(rawEvent?.pageX)) {
				forwarded.pageX = rawEvent.pageX - origin.x;
			}
			if (Number.isFinite(rawEvent?.pageY)) {
				forwarded.pageY = rawEvent.pageY - origin.y;
			}
			if (movementX !== undefined) {
				forwarded.movementX = movementX;
			}
			if (movementY !== undefined) {
				forwarded.movementY = movementY;
			}
			if (Number.isFinite(rawEvent?.button)) forwarded.button = rawEvent.button;
			if (Number.isFinite(rawEvent?.buttons)) {
				forwarded.buttons = rawEvent.buttons;
			}
			if (isPointer) {
				if (incomingPointerId !== undefined) {
					forwarded.pointerId = incomingPointerId;
				}
				if (typeof rawEvent?.pointerType === 'string') {
					forwarded.pointerType = rawEvent.pointerType;
				}
				if (typeof rawEvent?.isPrimary === 'boolean') {
					forwarded.isPrimary = rawEvent.isPrimary;
				}
				if (Number.isFinite(rawEvent?.pressure)) {
					forwarded.pressure = rawEvent.pressure;
				}
			}
			if (typeof rawEvent?.ctrlKey === 'boolean') {
				forwarded.ctrlKey = rawEvent.ctrlKey;
			}
			if (typeof rawEvent?.shiftKey === 'boolean') {
				forwarded.shiftKey = rawEvent.shiftKey;
			}
			if (typeof rawEvent?.altKey === 'boolean') {
				forwarded.altKey = rawEvent.altKey;
			}
			if (typeof rawEvent?.metaKey === 'boolean') {
				forwarded.metaKey = rawEvent.metaKey;
			}
			this.pendingMoveEvents.set(type, forwarded);
		}
		this.scheduleMoveFlush();
	}

	private buildForwardedPointerEvent(
		type: string,
		nodeId: number,
		rawEvent: any,
	): ForwardedViewportEvent {
		const isNonBubblingHover =
			type === 'mouseenter' ||
			type === 'mouseleave' ||
			type === 'pointerenter' ||
			type === 'pointerleave';
		const forwarded: ForwardedViewportEvent = {
			type,
			nodeId,
			bubbles: Boolean(rawEvent?.bubbles ?? !isNonBubblingHover),
			cancelable: Boolean(rawEvent?.cancelable ?? !isNonBubblingHover),
		};
		if (rawEvent?.relatedTarget !== undefined) {
			const relId = rawEvent.relatedTarget
				? this.findNodeId(rawEvent.relatedTarget)
				: -1;
			forwarded.relatedTargetNodeId = relId >= 0 ? relId : null;
		}
		const origin = this.getRootOrigin();
		const rootScrollLeft = this.rootEl.scrollLeft || 0;
		const rootScrollTop = this.rootEl.scrollTop || 0;
		if (Number.isFinite(rawEvent?.clientX)) {
			forwarded.clientX = rawEvent.clientX - origin.x;
			forwarded.pageX = forwarded.clientX + rootScrollLeft;
		} else if (Number.isFinite(rawEvent?.pageX)) {
			forwarded.pageX = rawEvent.pageX - origin.x;
		}
		if (Number.isFinite(rawEvent?.clientY)) {
			forwarded.clientY = rawEvent.clientY - origin.y;
			forwarded.pageY = forwarded.clientY + rootScrollTop;
		} else if (Number.isFinite(rawEvent?.pageY)) {
			forwarded.pageY = rawEvent.pageY - origin.y;
		}
		if (Number.isFinite(rawEvent?.offsetX)) {
			forwarded.offsetX = rawEvent.offsetX;
		}
		if (Number.isFinite(rawEvent?.offsetY)) {
			forwarded.offsetY = rawEvent.offsetY;
		}
		if (Number.isFinite(rawEvent?.screenX)) {
			forwarded.screenX = rawEvent.screenX;
		}
		if (Number.isFinite(rawEvent?.screenY)) {
			forwarded.screenY = rawEvent.screenY;
		}
		if (Number.isFinite(rawEvent?.movementX)) {
			forwarded.movementX = rawEvent.movementX;
		}
		if (Number.isFinite(rawEvent?.movementY)) {
			forwarded.movementY = rawEvent.movementY;
		}
		if (Number.isFinite(rawEvent?.detail)) forwarded.detail = rawEvent.detail;
		if (Number.isFinite(rawEvent?.button)) forwarded.button = rawEvent.button;
		if (Number.isFinite(rawEvent?.buttons)) {
			forwarded.buttons = rawEvent.buttons;
		}
		if (Number.isFinite(rawEvent?.which)) forwarded.which = rawEvent.which;
		if (type.startsWith('pointer')) {
			if (Number.isFinite(rawEvent?.pointerId)) {
				forwarded.pointerId = rawEvent.pointerId;
			}
			if (typeof rawEvent?.pointerType === 'string') {
				forwarded.pointerType = rawEvent.pointerType;
			}
			if (typeof rawEvent?.isPrimary === 'boolean') {
				forwarded.isPrimary = rawEvent.isPrimary;
			}
			if (Number.isFinite(rawEvent?.pressure)) {
				forwarded.pressure = rawEvent.pressure;
			}
		}
		if (typeof rawEvent?.ctrlKey === 'boolean') {
			forwarded.ctrlKey = rawEvent.ctrlKey;
		}
		if (typeof rawEvent?.shiftKey === 'boolean') {
			forwarded.shiftKey = rawEvent.shiftKey;
		}
		if (typeof rawEvent?.altKey === 'boolean') {
			forwarded.altKey = rawEvent.altKey;
		}
		if (typeof rawEvent?.metaKey === 'boolean') {
			forwarded.metaKey = rawEvent.metaKey;
		}
		if (type === 'wheel') {
			if (Number.isFinite(rawEvent?.deltaX)) forwarded.deltaX = rawEvent.deltaX;
			if (Number.isFinite(rawEvent?.deltaY)) forwarded.deltaY = rawEvent.deltaY;
			if (Number.isFinite(rawEvent?.deltaZ)) forwarded.deltaZ = rawEvent.deltaZ;
			if (Number.isFinite(rawEvent?.deltaMode)) {
				forwarded.deltaMode = rawEvent.deltaMode;
			}
		}
		return forwarded;
	}

	private markOverOutInTurn(type: string): void {
		this.recentOverOutInTurn.add(type);
		if (!this.clearOverOutScheduled) {
			this.clearOverOutScheduled = true;
			queueMicrotask(() => {
				this.clearOverOutScheduled = false;
				this.recentOverOutInTurn.clear();
			});
		}
	}

	private isExplicitlyDraggableTarget(rawTarget: any): boolean {
		let cur: any = rawTarget;
		while (cur && cur !== this.shadowRoot) {
			if (typeof cur.getAttribute === 'function') {
				const attr = cur.getAttribute('draggable');
				if (typeof attr === 'string') {
					if (attr === 'true') return true;
					if (attr === 'false') return false;
					const normalized = attr.trim().toLowerCase();
					if (normalized === 'true') return true;
					if (normalized === 'false') return false;
				}
			}
			if (cur === this.rootEl) break;
			cur = cur.parentNode ?? cur.host ?? null;
		}
		return false;
	}

	private serializeTouchList(
		list: any,
		origin: { x: number; y: number },
	): ForwardedTouchPoint[] {
		const out: ForwardedTouchPoint[] = [];
		const len = Number(list?.length ?? 0);
		if (!Number.isFinite(len) || len <= 0) return out;
		for (let i = 0; i < len; i++) {
			const t = list[i];
			if (!t || typeof t !== 'object') continue;
			const pt: ForwardedTouchPoint = {
				identifier: Number.isFinite(t.identifier) ? t.identifier : 0,
			};
			if (Number.isFinite(t.clientX)) pt.clientX = t.clientX - origin.x;
			if (Number.isFinite(t.clientY)) pt.clientY = t.clientY - origin.y;
			if (Number.isFinite(t.pageX)) pt.pageX = t.pageX - origin.x;
			if (Number.isFinite(t.pageY)) pt.pageY = t.pageY - origin.y;
			if (Number.isFinite(t.screenX)) pt.screenX = t.screenX;
			if (Number.isFinite(t.screenY)) pt.screenY = t.screenY;
			if (Number.isFinite(t.radiusX)) pt.radiusX = t.radiusX;
			if (Number.isFinite(t.radiusY)) pt.radiusY = t.radiusY;
			if (Number.isFinite(t.rotationAngle)) pt.rotationAngle = t.rotationAngle;
			if (Number.isFinite(t.force)) pt.force = t.force;
			if (t.target) {
				const tid = this.findNodeId(t.target);
				if (tid >= 0) pt.targetNodeId = tid;
			}
			out.push(pt);
		}
		return out;
	}

	private buildForwardedTouchEvent(
		type: string,
		nodeId: number,
		rawEvent: any,
	): ForwardedViewportEvent {
		const origin = this.getRootOrigin();
		const forwarded: ForwardedViewportEvent = {
			type,
			nodeId,
			bubbles: Boolean(rawEvent?.bubbles ?? true),
			cancelable: Boolean(rawEvent?.cancelable ?? type !== 'touchcancel'),
			touches: this.serializeTouchList(rawEvent?.touches, origin),
			targetTouches: this.serializeTouchList(rawEvent?.targetTouches, origin),
			changedTouches: this.serializeTouchList(rawEvent?.changedTouches, origin),
		};
		if (typeof rawEvent?.ctrlKey === 'boolean') {
			forwarded.ctrlKey = rawEvent.ctrlKey;
		}
		if (typeof rawEvent?.shiftKey === 'boolean') {
			forwarded.shiftKey = rawEvent.shiftKey;
		}
		if (typeof rawEvent?.altKey === 'boolean') {
			forwarded.altKey = rawEvent.altKey;
		}
		if (typeof rawEvent?.metaKey === 'boolean') {
			forwarded.metaKey = rawEvent.metaKey;
		}
		return forwarded;
	}

	private clearDragStateOnRelease(type: string, rawEvent: any): void {
		if (type === 'mouseup') {
			this.activeMouseButtonDown = false;
			this.activeMouseDrag = false;
			if (this.activeCapturedPointers.size === 0) {
				this.activeDragNodeId = null;
			}
			return;
		}
		if (type === 'pointerup' || type === 'pointercancel') {
			if (Number.isFinite(rawEvent?.pointerId)) {
				this.activeCapturedPointers.delete(Math.trunc(rawEvent.pointerId));
			}
			if (
				!this.activeMouseButtonDown &&
				this.activeCapturedPointers.size === 0
			) {
				this.activeMouseDrag = false;
				this.activeDragNodeId = null;
			}
		}
	}

	private handleHostDocumentTouchEvent(type: string, rawEvent: any): void {
		if (this.disposed || this.activeTouchDragNodeId === null) return;
		if (rawEvent && typeof rawEvent === 'object') {
			if (this.forwardedPointerEvents.has(rawEvent)) return;
			this.forwardedPointerEvents.add(rawEvent);
		}
		const targetNodeId = this.nodes.has(this.activeTouchDragNodeId)
			? this.activeTouchDragNodeId
			: 0;
		if (this.pendingMoveEvents.size > 0) {
			this.flushPendingMoveEvents();
		}
		this.dispatchForwardedEvent(
			this.buildForwardedTouchEvent(type, targetNodeId, rawEvent),
		);
		if (
			(type === 'touchend' || type === 'touchcancel') &&
			(!rawEvent?.touches || Number(rawEvent.touches.length) === 0)
		) {
			this.activeTouchDragNodeId = null;
		}
	}

	private eventOriginatedInShadow(rawEvent: any): boolean {
		if (typeof rawEvent?.composedPath === 'function') {
			try {
				const path = rawEvent.composedPath();
				if (Array.isArray(path)) {
					return (
						path.includes(this.shadowRoot) ||
						(Boolean(this.hostEl) && path.includes(this.hostEl))
					);
				}
			} catch {
				// Fall through to target check.
			}
		}
		return (
			rawEvent?.target === this.shadowRoot ||
			(Boolean(this.hostEl) && rawEvent?.target === this.hostEl) ||
			(Boolean(rawEvent?.target) && this.nodeIds.has(rawEvent.target))
		);
	}

	private handleHostDocumentPointerEvent(type: string, rawEvent: any): void {
		if (this.disposed) return;
		const pointerLockActive = this.isPointerLockActive();
		const isDragEvent =
			type === 'mousemove' ||
			type === 'pointermove' ||
			type === 'pointerrawupdate' ||
			type === 'mouseup' ||
			type === 'pointerup' ||
			type === 'pointercancel';
		const dragActive =
			isDragEvent &&
			(this.activeMouseDrag || this.activeCapturedPointers.size > 0);
		if (!pointerLockActive && !dragActive) return;
		const pointerId =
			type.startsWith('pointer') && Number.isFinite(rawEvent?.pointerId)
				? Math.trunc(rawEvent.pointerId)
				: null;
		const capturedNodeId =
			pointerId !== null
				? (this.activeCapturedPointers.get(pointerId) ?? null)
				: null;
		const hasActiveCapture =
			capturedNodeId !== null &&
			capturedNodeId >= 0 &&
			this.nodes.has(capturedNodeId);
		if (
			!pointerLockActive &&
			!hasActiveCapture &&
			(type === 'mouseup' ||
				type === 'pointerup' ||
				type === 'pointercancel') &&
			this.eventOriginatedInShadow(rawEvent)
		) {
			return;
		}
		if (rawEvent && typeof rawEvent === 'object') {
			if (this.forwardedPointerEvents.has(rawEvent)) return;
			this.forwardedPointerEvents.add(rawEvent);
		}
		const lockedNodeId = pointerLockActive
			? this.getActivePointerLockNodeId()
			: null;
		const targetNodeId =
			(lockedNodeId !== null && lockedNodeId > 0 ? lockedNodeId : null) ??
			(capturedNodeId !== null &&
			capturedNodeId >= 0 &&
			this.nodes.has(capturedNodeId)
				? capturedNodeId
				: null) ??
			(!pointerLockActive &&
			this.activeDragNodeId !== null &&
			this.nodes.has(this.activeDragNodeId)
				? this.activeDragNodeId
				: null) ??
			(this.lastRequestedPointerLockNodeId !== null &&
			this.nodes.has(this.lastRequestedPointerLockNodeId)
				? this.lastRequestedPointerLockNodeId
				: null) ??
			(this.lastFocusedNodeId !== null && this.nodes.has(this.lastFocusedNodeId)
				? this.lastFocusedNodeId
				: null) ??
			0;
		if (
			type === 'mousemove' ||
			type === 'pointermove' ||
			type === 'pointerrawupdate'
		) {
			this.enqueueMoveEvent(type, targetNodeId, rawEvent);
			return;
		}
		if (this.pendingMoveEvents.size > 0) {
			this.flushPendingMoveEvents();
		}
		const forwarded = this.buildForwardedPointerEvent(
			type,
			targetNodeId,
			rawEvent,
		);
		this.dispatchForwardedEvent(forwarded);
		this.clearDragStateOnRelease(type, rawEvent);
		if (isAudioGestureEvent(type)) {
			this.notifyAudioUserGesture();
		}
	}

	private handleHostDocumentKeyEvent(type: string, rawEvent: any): void {
		if (this.disposed) return;
		if (rawEvent && typeof rawEvent === 'object') {
			if (this.forwardedKeyEvents.has(rawEvent)) return;
		}
		const lockedNodeId = this.getActivePointerLockNodeId();
		const hasPointerLock = lockedNodeId !== null;
		if (!hasPointerLock) {
			if (!this.viewportActive || !this.isHostViewportVisible()) return;
			const hostDocRef = this.hostDoc as unknown as {
				activeElement?: any;
			};
			if (
				this.isHostEditableElement(rawEvent?.target) ||
				this.isHostEditableElement(hostDocRef.activeElement)
			) {
				this.viewportActive = false;
				return;
			}
		}
		let targetNodeId = 0;
		if (lockedNodeId !== null) {
			targetNodeId = lockedNodeId;
		} else if (
			this.lastFocusedNodeId !== null &&
			this.nodes.has(this.lastFocusedNodeId)
		) {
			targetNodeId = this.lastFocusedNodeId;
		} else if (
			this.lastInteractedNodeId !== null &&
			this.nodes.has(this.lastInteractedNodeId)
		) {
			targetNodeId = this.lastInteractedNodeId;
		}
		if (rawEvent && typeof rawEvent === 'object') {
			this.forwardedKeyEvents.add(rawEvent);
		}
		if (this.pendingMoveEvents.size > 0) {
			this.flushPendingMoveEvents();
		}
		const forwarded = this.buildForwardedKeyEvent(type, targetNodeId, rawEvent);
		this.dispatchForwardedEvent(forwarded);
		if (isAudioGestureEvent(type)) {
			this.notifyAudioUserGesture();
		}
	}

	private handleShadowEvent(type: string, rawEvent: any): void {
		if (this.disposed) return;
		let rawTarget: any = null;
		if (typeof rawEvent?.composedPath === 'function') {
			try {
				const path = rawEvent.composedPath();
				if (Array.isArray(path) && path.length > 0) {
					for (let i = 0; i < path.length; i++) {
						const item = path[i];
						if (
							item === this.shadowRoot ||
							item === this.hostEl ||
							item === this.hostDoc
						) {
							break;
						}
						if (item && this.nodeIds.has(item)) {
							rawTarget = item;
							break;
						}
					}
					if (!rawTarget) {
						rawTarget = path[0] ?? null;
					}
				}
			} catch {
				rawTarget = null;
			}
		}
		if (!rawTarget) {
			try {
				rawTarget = rawEvent?.target ?? null;
			} catch {
				rawTarget = null;
			}
		}
		if (
			typeof rawEvent?.preventDefault === 'function' &&
			this.shouldPreventNativeNavigation(type, rawEvent, rawTarget)
		) {
			rawEvent.preventDefault();
		}
		const elementTarget =
			rawTarget?.nodeType === 3
				? (rawTarget.parentNode ?? rawTarget)
				: rawTarget;
		const nodeId = this.findNodeId(elementTarget);
		if (type === 'pointerdown' || type === 'mousedown') {
			this.lastInteractionAtMs = Date.now();
			this.viewportActive = true;
			this.activeMouseDrag = true;
			if (type === 'mousedown') {
				this.activeMouseButtonDown = true;
			}
			if (nodeId >= 0) {
				this.lastInteractedNodeId = nodeId;
				this.activeDragNodeId = nodeId;
			}
			if (
				(type === 'mousedown' && !this.isDropdownOptionTarget(rawTarget)) ||
				(type === 'pointerdown' &&
					(rawTarget?.tagName?.toLowerCase?.() === 'canvas' ||
						(nodeId > 0 && this.nodeTagNames.get(nodeId) === 'canvas')))
			) {
				this.ensureShadowTargetFocusable(rawTarget, nodeId);
			}
			if (
				type === 'mousedown' &&
				this.pendingPointerLockRequest !== null &&
				!this.isPointerLockActive()
			) {
				const pending = this.pendingPointerLockRequest;
				this.requestPointerLockForNode(pending.nodeId, pending.options, true);
			}
		} else if (type === 'touchstart') {
			this.viewportActive = true;
			if (nodeId >= 0) {
				this.lastInteractedNodeId = nodeId;
				this.activeTouchDragNodeId = nodeId;
			}
		} else if (type === 'click') {
			this.lastInteractionAtMs = Date.now();
			if (
				this.pendingPointerLockRequest !== null &&
				!this.isPointerLockActive()
			) {
				const pending = this.pendingPointerLockRequest;
				this.requestPointerLockForNode(pending.nodeId, pending.options, true);
			}
		} else if (type === 'focusin' || type === 'focus') {
			this.viewportActive = true;
			if (nodeId >= 0) {
				this.lastFocusedNodeId = nodeId;
				const focusTarget =
					rawTarget?.nodeType === 3
						? (rawTarget.parentNode ?? rawTarget)
						: rawTarget;
				if (typeof focusTarget?.value === 'string') {
					let entry = this.recentUserValues.get(nodeId);
					if (!entry) {
						entry = { history: new Set(), lastInputTime: 0 };
						this.recentUserValues.set(nodeId, entry);
					}
					entry.history.add(focusTarget.value);
				}
			}
		} else if (type === 'blur' || type === 'focusout') {
			if (nodeId >= 0 && this.lastFocusedNodeId === nodeId) {
				this.lastFocusedNodeId = null;
			}
		}
		if (nodeId >= 0) {
			if (
				type === 'mousemove' ||
				type === 'pointermove' ||
				type === 'pointerrawupdate'
			) {
				if (!(
					rawEvent &&
					typeof rawEvent === 'object' &&
					this.forwardedPointerEvents.has(rawEvent)
				)) {
					if (rawEvent && typeof rawEvent === 'object') {
						this.forwardedPointerEvents.add(rawEvent);
					}
					const pointerId =
						type.startsWith('pointer') && Number.isFinite(rawEvent?.pointerId)
							? Math.trunc(rawEvent.pointerId)
							: null;
					const capturedNodeId =
						pointerId !== null
							? (this.activeCapturedPointers.get(pointerId) ?? null)
							: null;
					const resolvedNodeId =
						capturedNodeId !== null && this.nodes.has(capturedNodeId)
							? capturedNodeId
							: nodeId;
					this.enqueueMoveEvent(type, resolvedNodeId, rawEvent);
				}
			} else if (
				type === 'touchstart' ||
				type === 'touchmove' ||
				type === 'touchend' ||
				type === 'touchcancel'
			) {
				if (!(
					rawEvent &&
					typeof rawEvent === 'object' &&
					this.forwardedPointerEvents.has(rawEvent)
				)) {
					if (rawEvent && typeof rawEvent === 'object') {
						this.forwardedPointerEvents.add(rawEvent);
					}
					if (this.pendingMoveEvents.size > 0) {
						this.flushPendingMoveEvents();
					}
					const targetNodeId =
						type !== 'touchstart' &&
						this.activeTouchDragNodeId !== null &&
						this.nodes.has(this.activeTouchDragNodeId)
							? this.activeTouchDragNodeId
							: nodeId;
					this.dispatchForwardedEvent(
						this.buildForwardedTouchEvent(type, targetNodeId, rawEvent),
					);
				}
				if (
					(type === 'touchend' || type === 'touchcancel') &&
					(!rawEvent?.touches || Number(rawEvent.touches.length) === 0)
				) {
					this.activeTouchDragNodeId = null;
				}
			} else if (
				type === 'keydown' ||
				type === 'keyup' ||
				type === 'keypress'
			) {
				if (rawEvent && typeof rawEvent === 'object') {
					this.forwardedKeyEvents.add(rawEvent);
				}
				if (
					type === 'keydown' &&
					(rawEvent?.key === 'ArrowDown' ||
						rawEvent?.key === 'ArrowUp' ||
						rawEvent?.key === 'Enter' ||
						rawEvent?.key === 'Escape' ||
						rawEvent?.key === 'Tab')
				) {
					this.recentUserValues.delete(nodeId);
				}
				if (this.pendingMoveEvents.size > 0) {
					this.flushPendingMoveEvents();
				}
				this.dispatchForwardedEvent(
					this.buildForwardedKeyEvent(type, nodeId, rawEvent),
				);
			} else if (
				type === 'mousedown' ||
				type === 'mouseup' ||
				type === 'wheel' ||
				type === 'mouseover' ||
				type === 'mouseout' ||
				type === 'mouseenter' ||
				type === 'mouseleave' ||
				type === 'pointerdown' ||
				type === 'pointerup' ||
				type === 'pointercancel' ||
				type === 'pointerover' ||
				type === 'pointerout' ||
				type === 'pointerenter' ||
				type === 'pointerleave'
			) {
				// In real browsers, `mouseover`/`mouseout`/`pointerover`/`pointerout`
				// are immediately followed in the same turn by `mouseenter`/`mouseleave`/
				// `pointerenter`/`pointerleave` for every ancestor crossed. Since
				// WorkerDomBridge synthesizes the spec-compliant enter/leave ancestor
				// chain from over/out + relatedTargetNodeId, suppress redundant native
				// enter/leave captures to avoid double-firing and IPC floods while still
				// forwarding standalone enter/leave dispatches.
				const suppressRedundantEnterLeave =
					(type === 'mouseenter' &&
						this.recentOverOutInTurn.has('mouseover')) ||
					(type === 'mouseleave' && this.recentOverOutInTurn.has('mouseout')) ||
					(type === 'pointerenter' &&
						this.recentOverOutInTurn.has('pointerover')) ||
					(type === 'pointerleave' &&
						this.recentOverOutInTurn.has('pointerout'));
				if (
					!suppressRedundantEnterLeave &&
					!(
						rawEvent &&
						typeof rawEvent === 'object' &&
						this.forwardedPointerEvents.has(rawEvent)
					)
				) {
					if (rawEvent && typeof rawEvent === 'object') {
						this.forwardedPointerEvents.add(rawEvent);
					}
					if (
						type === 'mouseover' ||
						type === 'mouseout' ||
						type === 'pointerover' ||
						type === 'pointerout'
					) {
						this.markOverOutInTurn(type);
					}
					if (this.pendingMoveEvents.size > 0) {
						this.flushPendingMoveEvents();
					}
					const pointerId =
						type.startsWith('pointer') && Number.isFinite(rawEvent?.pointerId)
							? Math.trunc(rawEvent.pointerId)
							: null;
					const capturedNodeId =
						pointerId !== null
							? (this.activeCapturedPointers.get(pointerId) ?? null)
							: null;
					const resolvedNodeId =
						capturedNodeId !== null &&
						this.nodes.has(capturedNodeId) &&
						(type === 'pointerup' || type === 'pointercancel')
							? capturedNodeId
							: nodeId;
					this.dispatchForwardedEvent(
						this.buildForwardedPointerEvent(type, resolvedNodeId, rawEvent),
					);
				}
				this.clearDragStateOnRelease(type, rawEvent);
			} else {
				const target =
					rawTarget?.nodeType === 3
						? (rawTarget.parentNode ?? rawTarget)
						: rawTarget;
				if (
					(type === 'input' ||
						type === 'beforeinput' ||
						type === 'compositionupdate' ||
						type === 'compositionend' ||
						type === 'change') &&
					typeof target?.value === 'string'
				) {
					let entry = this.recentUserValues.get(nodeId);
					if (!entry) {
						entry = { history: new Set(), lastInputTime: 0 };
						this.recentUserValues.set(nodeId, entry);
					}
					if (entry.history.size >= 32) {
						const oldest = entry.history.values().next().value;
						if (oldest !== undefined) entry.history.delete(oldest);
					}
					entry.history.add(target.value);
					entry.lastInputTime = Date.now();
				} else if (type === 'click') {
					this.recentUserValues.clear();
				}
				const checkedVal =
					typeof target?.checked === 'boolean'
						? target.checked
						: typeof rawTarget?.checked === 'boolean'
							? rawTarget.checked
							: undefined;
				const origin = this.getRootOrigin();
				const rootScrollLeft = this.rootEl.scrollLeft || 0;
				const rootScrollTop = this.rootEl.scrollTop || 0;
				const clientX = Number.isFinite(rawEvent?.clientX)
					? rawEvent.clientX - origin.x
					: undefined;
				const clientY = Number.isFinite(rawEvent?.clientY)
					? rawEvent.clientY - origin.y
					: undefined;
				const forwarded: ForwardedViewportEvent = {
					type,
					nodeId,
					bubbles: Boolean(rawEvent?.bubbles ?? true),
					cancelable: Boolean(rawEvent?.cancelable ?? true),
					value:
						typeof target?.value === 'string'
							? target.value
							: typeof target?.value === 'number'
								? String(target.value)
								: undefined,
					checked: checkedVal,
					key: typeof rawEvent?.key === 'string' ? rawEvent.key : undefined,
					clientX,
					clientY,
					movementX: Number.isFinite(rawEvent?.movementX)
						? rawEvent.movementX
						: undefined,
					movementY: Number.isFinite(rawEvent?.movementY)
						? rawEvent.movementY
						: undefined,
					scrollTop:
						type === 'scroll' && typeof target?.scrollTop === 'number'
							? target.scrollTop
							: undefined,
					scrollLeft:
						type === 'scroll' && typeof target?.scrollLeft === 'number'
							? target.scrollLeft
							: undefined,
				};
				if (rawEvent?.relatedTarget !== undefined) {
					const relId = rawEvent.relatedTarget
						? this.findNodeId(rawEvent.relatedTarget)
						: -1;
					forwarded.relatedTargetNodeId = relId >= 0 ? relId : null;
				}
				if (typeof rawEvent?.code === 'string') forwarded.code = rawEvent.code;
				if (typeof rawEvent?.isComposing === 'boolean') {
					forwarded.isComposing = rawEvent.isComposing;
				}
				if (typeof rawEvent?.inputType === 'string') {
					forwarded.inputType = rawEvent.inputType;
				}
				if (typeof rawEvent?.data === 'string' || rawEvent?.data === null) {
					forwarded.data = rawEvent.data;
				}
				if (typeof rawEvent?.repeat === 'boolean') {
					forwarded.repeat = rawEvent.repeat;
				}
				if (Number.isFinite(rawEvent?.detail)) {
					forwarded.detail = rawEvent.detail;
				}
				if (Number.isFinite(rawEvent?.screenX)) {
					forwarded.screenX = rawEvent.screenX;
				}
				if (Number.isFinite(rawEvent?.screenY)) {
					forwarded.screenY = rawEvent.screenY;
				}
				if (clientX !== undefined) {
					forwarded.pageX = clientX + rootScrollLeft;
				} else if (Number.isFinite(rawEvent?.pageX)) {
					forwarded.pageX = rawEvent.pageX - origin.x;
				}
				if (clientY !== undefined) {
					forwarded.pageY = clientY + rootScrollTop;
				} else if (Number.isFinite(rawEvent?.pageY)) {
					forwarded.pageY = rawEvent.pageY - origin.y;
				}
				if (Number.isFinite(rawEvent?.offsetX)) {
					forwarded.offsetX = rawEvent.offsetX;
				}
				if (Number.isFinite(rawEvent?.offsetY)) {
					forwarded.offsetY = rawEvent.offsetY;
				}
				if (Number.isFinite(rawEvent?.button)) {
					forwarded.button = rawEvent.button;
				}
				if (Number.isFinite(rawEvent?.buttons)) {
					forwarded.buttons = rawEvent.buttons;
				}
				if (Number.isFinite(rawEvent?.which)) {
					forwarded.which = rawEvent.which;
				}
				if (typeof target?.selectionStart === 'number') {
					forwarded.selectionStart = target.selectionStart;
				}
				if (typeof target?.selectionEnd === 'number') {
					forwarded.selectionEnd = target.selectionEnd;
				}
				if (typeof rawEvent?.ctrlKey === 'boolean') {
					forwarded.ctrlKey = rawEvent.ctrlKey;
				}
				if (typeof rawEvent?.shiftKey === 'boolean') {
					forwarded.shiftKey = rawEvent.shiftKey;
				}
				if (typeof rawEvent?.altKey === 'boolean') {
					forwarded.altKey = rawEvent.altKey;
				}
				if (typeof rawEvent?.metaKey === 'boolean') {
					forwarded.metaKey = rawEvent.metaKey;
				}
				if (Number.isFinite(rawEvent?.deltaX)) {
					forwarded.deltaX = rawEvent.deltaX;
				}
				if (Number.isFinite(rawEvent?.deltaY)) {
					forwarded.deltaY = rawEvent.deltaY;
				}
				if (Number.isFinite(rawEvent?.deltaZ)) {
					forwarded.deltaZ = rawEvent.deltaZ;
				}
				if (Number.isFinite(rawEvent?.deltaMode)) {
					forwarded.deltaMode = rawEvent.deltaMode;
				}
				if (typeof rawEvent?.propertyName === 'string') {
					forwarded.propertyName = rawEvent.propertyName;
				}
				if (typeof rawEvent?.animationName === 'string') {
					forwarded.animationName = rawEvent.animationName;
				}
				if (Number.isFinite(rawEvent?.elapsedTime)) {
					forwarded.elapsedTime = rawEvent.elapsedTime;
				}
				if (typeof rawEvent?.pseudoElement === 'string') {
					forwarded.pseudoElement = rawEvent.pseudoElement;
				}
				if (typeof rawEvent?.newState === 'string') {
					forwarded.newState = rawEvent.newState;
				}
				if (typeof rawEvent?.oldState === 'string') {
					forwarded.oldState = rawEvent.oldState;
				}
				if (this.pendingMoveEvents.size > 0) {
					this.flushPendingMoveEvents();
				}
				if (type === 'scroll' && (this.geometryCache || this.onLayoutSync)) {
					if (nodeId === 0) {
						for (const id of this.lastLayoutMetrics.keys()) {
							this.dirtyLayoutNodeIds.add(id);
							this.priorityLayoutNodeIds.add(id);
						}
						for (const [id, role] of this.rootRoles) {
							if (role === this.htmlClass) {
								this.dirtyLayoutNodeIds.add(id);
								this.priorityLayoutNodeIds.add(id);
							}
						}
					} else if (nodeId > 0) {
						this.dirtyLayoutNodeIds.add(nodeId);
						this.priorityLayoutNodeIds.add(nodeId);
						const scrolledNode = this.getNode(nodeId);
						if (scrolledNode) {
							for (const id of this.lastLayoutMetrics.keys()) {
								if (id === nodeId) continue;
								const candidate = this.getNode(id);
								if (
									candidate &&
									this.isShadowIncludingDescendant(scrolledNode, candidate)
								) {
									this.dirtyLayoutNodeIds.add(id);
									this.priorityLayoutNodeIds.add(id);
								}
							}
							for (const id of this.observedLayoutNodeIds) {
								if (id === nodeId) continue;
								const candidate = this.getNode(id);
								if (
									candidate &&
									this.isShadowIncludingDescendant(scrolledNode, candidate)
								) {
									this.dirtyLayoutNodeIds.add(id);
									this.priorityLayoutNodeIds.add(id);
								}
							}
						}
					}
					this.syncDirtyLayouts(true);
				}
				const isFocusEvent =
					type === 'focusin' ||
					type === 'focus' ||
					type === 'blur' ||
					type === 'focusout';
				if (!(isFocusEvent && this.suppressFocusEchoDepth > 0)) {
					this.dispatchForwardedEvent(forwarded);
				}
			}
		}

		// Stop composed UI events at the closed ShadowRoot boundary so they never
		// leak out to host or parent document listeners.
		if (
			isStopPropagationEvent(type) &&
			typeof rawEvent?.stopPropagation === 'function'
		) {
			rawEvent.stopPropagation();
		}
		if (isHostInteractEvent(type)) {
			this.notifyHostInteract(type);
		}
		if (isAudioGestureEvent(type)) {
			this.notifyAudioUserGesture();
		}
	}

	private notifyAudioUserGesture(): void {
		this.hasUserGesture = true;
		if (this.disposed) return;
		const unmuteSize = this.deferredUnmuteMediaNodeIds.size;
		if (unmuteSize === 1) {
			const nodeId = this.deferredUnmuteMediaNodeIds.values().next().value!;
			this.deferredUnmuteMediaNodeIds.clear();
			this.autoplayMutedMediaNodeIds.delete(nodeId);
			const el = this.resolveMediaElement(nodeId);
			if (el) {
				const mediaEl = el as unknown as { muted?: boolean };
				mediaEl.muted = false;
			}
		} else if (unmuteSize > 1) {
			const batch = Array.from(this.deferredUnmuteMediaNodeIds);
			this.deferredUnmuteMediaNodeIds.clear();
			for (let i = 0; i < batch.length; i++) {
				const nodeId = batch[i];
				this.autoplayMutedMediaNodeIds.delete(nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) continue;
				const mediaEl = el as unknown as { muted?: boolean };
				mediaEl.muted = false;
			}
		}
		if (this.audioContexts.size === 0) return;
		for (const entry of this.audioContexts.values()) {
			if (
				!entry.explicitlySuspended &&
				entry.ctx.state === 'suspended' &&
				typeof entry.ctx.resume === 'function'
			) {
				try {
					const res = entry.ctx.resume();
					if (res && typeof (res as Promise<unknown>).catch === 'function') {
						void (res as Promise<unknown>).catch(() => {});
					}
				} catch {
					// Ignore resume errors if user gesture policy still rejects.
				}
			}
		}
	}

	private revokeBlobUrlSafe(blobUrl: string | undefined): void {
		if (!blobUrl || this.revokedBlobUrls.has(blobUrl)) return;
		if (this.revokedBlobUrls.size >= 4096) {
			this.revokedBlobUrls.clear();
		}
		this.revokedBlobUrls.add(blobUrl);
		if (
			typeof URL !== 'undefined' &&
			typeof URL.revokeObjectURL === 'function'
		) {
			try {
				URL.revokeObjectURL(blobUrl);
			} catch {
				// Ignore revoke errors during teardown or rapid src changes.
			}
		}
	}

	private cleanupHostAudioContext(ctxId: number): void {
		const entry = this.audioContexts.get(ctxId);
		if (!entry) return;
		this.audioContexts.delete(ctxId);
		for (const src of entry.sources.values()) {
			try {
				src.onended = null;
				src.stop?.();
			} catch {
				// Ignore already-stopped source errors.
			}
			try {
				src.disconnect?.();
			} catch {
				// Ignore disconnect errors.
			}
		}
		entry.sources.clear();
		for (const node of entry.nodes.values()) {
			try {
				node.disconnect?.();
			} catch {
				// Ignore disconnect errors.
			}
		}
		entry.nodes.clear();
		entry.gains.clear();
		entry.panners.clear();
		entry.buffers.clear();
		try {
			if (
				typeof entry.ctx.close === 'function' &&
				entry.ctx.state !== 'closed'
			) {
				const res = entry.ctx.close();
				if (res && typeof (res as Promise<unknown>).catch === 'function') {
					void (res as Promise<unknown>).catch(() => {});
				}
			}
		} catch {
			// Ignore close errors.
		}
	}

	private cleanupAudioContexts(): void {
		if (this.audioContexts.size > 0) {
			for (const ctxId of this.audioContexts.keys()) {
				this.cleanupHostAudioContext(ctxId);
			}
			this.audioContexts.clear();
		}
	}

	private applyHostAudioParam(
		param: AudioParam | undefined,
		rawValue: unknown,
		cmd: Record<string, unknown>,
	): void {
		if (!param) return;
		const val = Number(rawValue);
		const method = typeof cmd.method === 'string' ? cmd.method : 'value';
		const time = typeof cmd.time === 'number' ? cmd.time : 0;
		const tc = typeof cmd.timeConstant === 'number' ? cmd.timeConstant : 0;
		try {
			switch (method) {
				case 'setValueAtTime':
					if (Number.isFinite(val) && Number.isFinite(time)) {
						param.setValueAtTime(val, time);
					}
					break;
				case 'linearRampToValueAtTime':
					if (Number.isFinite(val) && Number.isFinite(time)) {
						param.linearRampToValueAtTime(val, time);
					}
					break;
				case 'exponentialRampToValueAtTime':
					if (Number.isFinite(val) && val !== 0 && Number.isFinite(time)) {
						param.exponentialRampToValueAtTime(val, time);
					}
					break;
				case 'setTargetAtTime':
					if (
						Number.isFinite(val) &&
						Number.isFinite(time) &&
						Number.isFinite(tc)
					) {
						param.setTargetAtTime(val, time, tc);
					}
					break;
				case 'cancelScheduledValues':
					if (Number.isFinite(time)) {
						param.cancelScheduledValues(time);
					}
					break;
				default:
					if (Number.isFinite(val)) {
						param.value = val;
					}
					break;
			}
		} catch {
			if (Number.isFinite(val)) {
				try {
					param.value = val;
				} catch {
					// Ignore invalid AudioParam writes.
				}
			}
		}
	}

	private connectAudioSourceChain(
		entry: HostAudioContextEntry,
		source: AudioNode,
		cmd: Record<string, unknown>,
	): void {
		const chainIds: number[] = [];
		if (Array.isArray(cmd.chainNodeIds)) {
			for (const rawId of cmd.chainNodeIds) {
				const nid = Number(rawId);
				if (Number.isFinite(nid) && !chainIds.includes(nid)) {
					chainIds.push(nid);
				}
			}
		} else {
			if (typeof cmd.gainId === 'number' && Number.isFinite(cmd.gainId)) {
				chainIds.push(cmd.gainId);
			}
			if (typeof cmd.pannerId === 'number' && Number.isFinite(cmd.pannerId)) {
				chainIds.push(cmd.pannerId);
			}
		}
		let current: AudioNode = source;
		for (const nid of chainIds) {
			const nextNode = entry.nodes.get(nid);
			if (nextNode) {
				try {
					current.connect(nextNode);
					current = nextNode;
				} catch {
					// Ignore invalid node connection.
				}
			}
		}
		try {
			current.connect(entry.ctx.destination);
		} catch {
			try {
				source.connect(entry.ctx.destination);
			} catch {
				// Ignore destination connect error.
			}
		}
	}

	private notifyHostInteract(type: string): void {
		if (this.disposed) return;
		const detail: HostInteractEvent = {
			type,
			instanceId: this.instanceId,
			timestamp: Date.now(),
		};
		if (this.onHostInteract) {
			this.onHostInteract(detail);
		}
		if (
			typeof this.hostEl.dispatchEvent === 'function' &&
			typeof CustomEvent === 'function'
		) {
			try {
				this.hostEl.dispatchEvent(
					new CustomEvent('stomp-viewport-interact', {
						bubbles: true,
						composed: false,
						detail,
					}),
				);
			} catch {
				// Ignore environments with non-standard CustomEvent/dispatchEvent.
			}
		}
	}

	/**
	 * Mounts a trusted host-owned ShadowRoot-ready overlay slot inside the
	 * closed ShadowRoot (e.g. for DirectLoader.mountShadow in-page ad
	 * replacement) with zero `<iframe>` elements.
	 */
	mountHostOverlay(
		slotId: string,
		options: HostOverlayOptions | null = {},
	): HostOverlayHandle | null {
		if (this.disposed || !slotId) return null;
		const opts = options ?? {};
		this.unmountHostOverlay(slotId);

		const slotEl = this.hostDoc.createElement('div');
		slotEl.setAttribute('data-stomp-host-overlay', slotId);
		slotEl.style.setProperty('box-sizing', 'border-box');
		slotEl.style.setProperty('pointer-events', 'auto');
		slotEl.style.setProperty('overflow', 'hidden');

		let nestedViewport: ViewportHost | null = null;
		if (opts.createViewport) {
			nestedViewport = new ViewportHost(slotEl as unknown as HostElementLike, {
				instanceId: `${this.instanceId}:overlay:${slotId}`,
				baseUrl: opts.viewportOptions?.baseUrl ?? this.baseUrl,
				hostDocument: this.hostDoc,
				resolveUrl: opts.viewportOptions?.resolveUrl ?? this.resolveUrl,
				loadAssetBlobUrl:
					opts.viewportOptions?.loadAssetBlobUrl ?? this.loadAssetBlobUrl,
				namespaceCustomProps:
					opts.viewportOptions?.namespaceCustomProps ??
					this.namespaceCustomProps,
				scopeViewportUnits:
					opts.viewportOptions?.scopeViewportUnits ?? this.scopeViewportUnits,
				onHostInteract:
					opts.viewportOptions?.onHostInteract ?? this.onHostInteract,
				...opts.viewportOptions,
			});
		}

		const applyRect = (rect: HostOverlayRect): void => {
			if (rect.left !== undefined) {
				slotEl.style.setProperty('left', `${rect.left}px`);
			}
			if (rect.top !== undefined) {
				slotEl.style.setProperty('top', `${rect.top}px`);
			}
			if (rect.width !== undefined) {
				slotEl.style.setProperty('width', `${rect.width}px`);
			}
			if (rect.height !== undefined) {
				slotEl.style.setProperty('height', `${rect.height}px`);
			}
		};

		let mountedInline = false;
		if (opts.replaceNodeId !== undefined) {
			const existing = this.getNode(opts.replaceNodeId) as
				HostDOMElementLike | undefined;
			if (!existing || !existing.parentNode) {
				nestedViewport?.dispose();
				return null;
			}
			slotEl.style.setProperty('display', 'block');
			existing.parentNode.insertBefore(slotEl, existing);
			this.collapseNode(opts.replaceNodeId);
			mountedInline = true;
		}

		if (!mountedInline) {
			if (!this.hostOverlayLayer) {
				const layer = this.hostDoc.createElement('div');
				layer.setAttribute('data-stomp-host-overlay-layer', '1');
				layer.style.setProperty('position', 'absolute');
				layer.style.setProperty('inset', '0');
				layer.style.setProperty('pointer-events', 'none');
				layer.style.setProperty('z-index', '2147483647');
				this.shadowRoot.appendChild(layer);
				this.hostOverlayLayer = layer;
			}
			slotEl.style.setProperty('position', 'absolute');
			this.hostOverlayLayer.appendChild(slotEl);
		}

		if (opts.rect) {
			applyRect(opts.rect);
		}

		let disposed = false;
		const handle: HostOverlayHandle = {
			slotId,
			element: slotEl,
			viewport: nestedViewport,
			updateRect: (rect: HostOverlayRect) => {
				if (!disposed && !this.disposed) applyRect(rect);
			},
			dispose: () => {
				if (disposed) return;
				disposed = true;
				nestedViewport?.dispose();
				if (slotEl.parentNode) {
					slotEl.parentNode.removeChild(slotEl);
				}
				this.hostOverlays.delete(slotId);
			},
		};
		this.hostOverlays.set(slotId, handle);
		return handle;
	}

	getHostOverlay(slotId: string): HostOverlayHandle | null {
		return this.hostOverlays.get(slotId) ?? null;
	}

	unmountHostOverlay(slotId: string): boolean {
		const existing = this.hostOverlays.get(slotId);
		if (!existing) return false;
		existing.dispose();
		return true;
	}

	/**
	 * Collapses (hides with `display: none !important`) a mirrored guest node
	 * inside the closed ShadowRoot (e.g. a blocked, overflowed, or replaced ad
	 * slot) while keeping the node in its parent so later DOM mutations never
	 * fail with NotFoundError.
	 */
	collapseNode(nodeId: number): boolean {
		if (this.disposed || nodeId <= 0) return false;
		this.collapsedNodeIds.add(nodeId);
		const existing = this.getNode(nodeId) as HostDOMElementLike | undefined;
		if (!existing || existing.nodeType !== 1) return false;
		existing.style.setProperty('display', 'none', 'important');
		return true;
	}

	private extractTimeRanges(
		ranges: TimeRanges | null | undefined,
	): Array<[number, number]> {
		const out: Array<[number, number]> = [];
		try {
			if (!ranges || typeof ranges.length !== 'number') return out;
			for (let i = 0; i < ranges.length; i++) {
				out.push([ranges.start(i), ranges.end(i)]);
			}
		} catch {
			// SourceBuffer or media element may not be ready yet.
		}
		return out;
	}

	private extractBufferedRanges(
		target: { buffered?: TimeRanges } | null | undefined,
	): Array<[number, number]> {
		return this.extractTimeRanges(target?.buffered);
	}

	private requestPointerLockForNode(
		nodeId: number,
		options?: unknown,
		fromUserGesture = false,
	): void {
		const el = this.resolveMediaElement(nodeId);
		if (!el) return;
		this.lastRequestedPointerLockNodeId = nodeId;
		this.pendingPointerLockRequest = { nodeId, options };
		this.viewportActive = true;
		this.lastFocusedNodeId = nodeId;
		if (
			typeof el.getAttribute !== 'function' ||
			el.getAttribute('tabindex') === null
		) {
			if (typeof el.setAttribute === 'function') {
				el.setAttribute('tabindex', '0');
			}
			try {
				(el as unknown as { tabIndex?: number }).tabIndex = 0;
			} catch {
				// Ignore read-only tabIndex in synthetic environments.
			}
		}
		this.focusElementSafe(el);

		type LockTarget = { requestPointerLock?: (opts?: unknown) => unknown };
		const attempts: Array<() => unknown> = [];
		const elLock = (el as unknown as LockTarget).requestPointerLock;
		if (typeof elLock === 'function') {
			if (options !== undefined) {
				attempts.push(() => elLock.call(el, options));
			}
			attempts.push(() => elLock.call(el));
		}
		const hostTarget = this.hostEl as unknown as LockTarget;
		if (
			(hostTarget as unknown) !== (el as unknown) &&
			typeof hostTarget?.requestPointerLock === 'function'
		) {
			if (options !== undefined) {
				attempts.push(() => hostTarget.requestPointerLock!(options));
			}
			attempts.push(() => hostTarget.requestPointerLock!());
		}
		if (attempts.length === 0) return;

		const emitLockError = (): void => {
			if (this.disposed || fromUserGesture) return;
			this.onEvent?.({
				type: 'pointerlockerror',
				nodeId: 0,
				bubbles: false,
				cancelable: false,
				pointerLockNodeId: null,
			});
		};

		const runAttempt = (idx: number): void => {
			if (this.disposed) return;
			if (idx >= attempts.length) {
				emitLockError();
				return;
			}
			try {
				const res = attempts[idx]();
				if (res && typeof (res as Promise<unknown>).catch === 'function') {
					void (res as Promise<unknown>).catch(() => {
						runAttempt(idx + 1);
					});
				}
			} catch {
				runAttempt(idx + 1);
			}
		};
		runAttempt(0);
	}

	private resolveMediaElement(nodeId: number): HostDOMElementLike | null {
		if (!Number.isFinite(nodeId) || nodeId <= 0) return null;
		let node = this.getNode(nodeId);
		if (!node && this.pending.length > 0) {
			this.flush();
			node = this.getNode(nodeId);
		}
		if (!node || node.nodeType !== 1) return null;
		return node as HostDOMElementLike;
	}

	private bindMediaElementListeners(
		nodeId: number,
		el: HostDOMElementLike,
	): void {
		if (this.boundMediaNodes.has(nodeId)) return;
		const mediaEl = el as unknown as {
			addEventListener?: (type: string, fn: () => void) => void;
			removeEventListener?: (type: string, fn: () => void) => void;
			currentTime?: number;
			duration?: number;
			paused?: boolean;
			ended?: boolean;
			readyState?: number;
			networkState?: number;
			videoWidth?: number;
			videoHeight?: number;
			muted?: boolean;
			volume?: number;
			playbackRate?: number;
			buffered?: TimeRanges;
			played?: TimeRanges;
			seekable?: TimeRanges;
			error?: { code?: number; message?: string } | null;
		};
		if (typeof mediaEl.addEventListener !== 'function') return;

		const events = [
			'loadedmetadata',
			'loadeddata',
			'canplay',
			'canplaythrough',
			'play',
			'playing',
			'pause',
			'seeking',
			'seeked',
			'timeupdate',
			'ended',
			'waiting',
			'progress',
			'volumechange',
			'ratechange',
			'durationchange',
			'emptied',
			'stalled',
			'suspend',
			'resize',
			'error',
		];
		const bound: Array<{ type: string; fn: () => void }> = [];
		for (const type of events) {
			const fn = (): void => {
				if (this.disposed) return;
				if (type === 'playing' || type === 'pause' || type === 'ended') {
					this.pendingPlayMediaNodeIds.delete(nodeId);
				}
				if (
					type === 'loadedmetadata' ||
					type === 'loadeddata' ||
					type === 'canplay' ||
					type === 'canplaythrough' ||
					type === 'resize'
				) {
					this.priorityLayoutNodeIds.add(nodeId);
					this.queueMediaAncestorsPriority(el);
					if (
						!this.renderBlocked &&
						(this.geometryCache || this.onLayoutSync)
					) {
						this.syncDirtyLayouts(true);
					} else {
						this.scheduleFlush();
					}
				}
				if (
					(type === 'canplay' || type === 'canplaythrough') &&
					this.pendingPlayMediaNodeIds.has(nodeId) &&
					mediaEl.paused &&
					typeof (mediaEl as { play?: () => Promise<void> }).play === 'function'
				) {
					const playable = mediaEl as unknown as {
						play: () => Promise<void>;
						muted?: boolean;
						volume?: number;
					};
					try {
						void Promise.resolve(playable.play()).then(
							() => {
								this.pendingPlayMediaNodeIds.delete(nodeId);
							},
							(err: unknown) => {
								const errName = (err as { name?: string } | null)?.name;
								if (
									errName === 'NotAllowedError' &&
									!this.hasUserGesture &&
									!playable.muted
								) {
									this.autoplayMutedMediaNodeIds.add(nodeId);
									this.deferredUnmuteMediaNodeIds.delete(nodeId);
									try {
										playable.muted = true;
										this.onMediaEvent?.({
											kind: 'media',
											nodeId,
											type: 'volumechange',
											state: {
												muted: true,
												volume:
													typeof playable.volume === 'number'
														? playable.volume
														: 1,
											},
										});
										void Promise.resolve(playable.play()).then(
											() => {
												this.pendingPlayMediaNodeIds.delete(nodeId);
											},
											() => {
												this.pendingPlayMediaNodeIds.delete(nodeId);
											},
										);
									} catch {
										this.pendingPlayMediaNodeIds.delete(nodeId);
									}
								} else if (errName !== 'AbortError') {
									this.pendingPlayMediaNodeIds.delete(nodeId);
								}
							},
						);
					} catch {
						this.pendingPlayMediaNodeIds.delete(nodeId);
					}
				}
				this.onMediaEvent?.({
					kind: 'media',
					nodeId,
					type,
					state: {
						currentTime:
							typeof mediaEl.currentTime === 'number' ? mediaEl.currentTime : 0,
						duration:
							typeof mediaEl.duration === 'number'
								? mediaEl.duration
								: Number.NaN,
						paused: Boolean(mediaEl.paused),
						ended: Boolean(mediaEl.ended),
						readyState:
							typeof mediaEl.readyState === 'number' ? mediaEl.readyState : 0,
						networkState:
							typeof mediaEl.networkState === 'number'
								? mediaEl.networkState
								: 0,
						videoWidth:
							typeof mediaEl.videoWidth === 'number' ? mediaEl.videoWidth : 0,
						videoHeight:
							typeof mediaEl.videoHeight === 'number' ? mediaEl.videoHeight : 0,
						muted: Boolean(mediaEl.muted),
						volume: typeof mediaEl.volume === 'number' ? mediaEl.volume : 1,
						playbackRate:
							typeof mediaEl.playbackRate === 'number'
								? mediaEl.playbackRate
								: 1,
						buffered: this.extractBufferedRanges(mediaEl),
						played: this.extractTimeRanges(mediaEl.played),
						seekable: this.extractTimeRanges(mediaEl.seekable),
						error: mediaEl.error
							? {
									code: Number(mediaEl.error.code) || 0,
									message: String(mediaEl.error.message ?? ''),
								}
							: null,
					},
				});
			};
			mediaEl.addEventListener(type, fn);
			bound.push({ type, fn });
		}
		this.boundMediaNodes.set(nodeId, () => {
			if (typeof mediaEl.removeEventListener !== 'function') return;
			for (const item of bound) {
				try {
					mediaEl.removeEventListener(item.type, item.fn);
				} catch {
					// Ignore media listener cleanup errors.
				}
			}
		});
	}

	private collectPlayingMediaToResume(
		movedNode: HostDOMNodeLike,
	): Array<{ play?: () => Promise<void> }> {
		if (this.mediaNodeIds.size === 0 || !movedNode.parentNode) return [];
		const out: Array<{ play?: () => Promise<void> }> = [];
		const movedContains = (
			movedNode as unknown as {
				contains?: (other: HostDOMNodeLike) => boolean;
			}
		).contains;
		for (const mediaId of this.mediaNodeIds) {
			const mediaNode = this.getNode(mediaId);
			if (!mediaNode) continue;
			const isMatch =
				mediaNode === movedNode ||
				(typeof movedContains === 'function' &&
					movedContains.call(movedNode, mediaNode));
			if (!isMatch) continue;
			const mediaEl = mediaNode as unknown as {
				paused?: boolean;
				ended?: boolean;
				play?: () => Promise<void>;
			};
			if (
				(!mediaEl.paused || this.pendingPlayMediaNodeIds.has(mediaId)) &&
				!mediaEl.ended &&
				typeof mediaEl.play === 'function'
			) {
				out.push(mediaEl);
			}
		}
		return out;
	}

	private resumePlayingMedia(
		elements: Array<{ play?: () => Promise<void> }>,
	): void {
		for (let i = 0; i < elements.length; i++) {
			const mediaEl = elements[i];
			if (typeof mediaEl.play === 'function') {
				try {
					void Promise.resolve(mediaEl.play()).catch(() => {});
				} catch {
					// Ignore play() rejections during DOM reparenting.
				}
			}
		}
	}

	private static extractErrorName(err: unknown): string {
		if (err instanceof Error && err.name) return err.name;
		if (
			err &&
			typeof err === 'object' &&
			typeof (err as { name?: unknown }).name === 'string' &&
			(err as { name: string }).name
		) {
			return (err as { name: string }).name;
		}
		return 'Error';
	}

	private attachSourceBufferNow(
		msId: number,
		sbId: number,
		mimeType: string,
		ms: MediaSource,
	): void {
		let sb: SourceBuffer;
		try {
			sb = ms.addSourceBuffer(mimeType);
		} catch (err) {
			this.pendingSbIds.delete(sbId);
			this.pendingSbCommands.delete(sbId);
			this.onMediaEvent?.({
				kind: 'sb',
				msId,
				sbId,
				type: 'error',
				errorName: ViewportHost.extractErrorName(err),
				message: err instanceof Error ? err.message : String(err),
				buffered: [],
			});
			return;
		}
		const entry = {
			sb,
			queue: [] as Array<() => void>,
			queueHead: 0,
			msId,
			sbId,
			cleanup: [] as Array<() => void>,
		};
		this.sourceBuffers.set(sbId, entry);
		this.pendingSbIds.delete(sbId);
		for (const evType of [
			'updatestart',
			'update',
			'updateend',
			'error',
			'abort',
		] as const) {
			const fn = (): void => {
				if (this.disposed) return;
				this.onMediaEvent?.({
					kind: 'sb',
					msId,
					sbId,
					type: evType,
					buffered: this.extractBufferedRanges(sb),
				});
				if (evType === 'updateend' || evType === 'abort') {
					this.flushSourceBufferQueue(entry);
				}
			};
			sb.addEventListener(evType, fn);
			entry.cleanup.push(() => {
				try {
					sb.removeEventListener(evType, fn);
				} catch {
					// Ignore SourceBuffer listener cleanup errors.
				}
			});
		}
		const queued = this.pendingSbCommands.get(sbId);
		if (queued) {
			this.pendingSbCommands.delete(sbId);
			for (let i = 0; i < queued.length; i++) {
				this.handleMediaCommand(queued[i]);
			}
		}
	}

	private flushSourceBufferQueue(entry: {
		sb: SourceBuffer;
		queue: Array<() => void>;
		queueHead: number;
		msId: number;
		sbId: number;
	}): void {
		while (entry.queueHead < entry.queue.length && !entry.sb.updating) {
			const op = entry.queue[entry.queueHead++]!;
			if (entry.queueHead >= entry.queue.length) {
				entry.queue.length = 0;
				entry.queueHead = 0;
			} else if (
				entry.queueHead >= 64 &&
				entry.queueHead * 2 >= entry.queue.length
			) {
				entry.queue.splice(0, entry.queueHead);
				entry.queueHead = 0;
			}
			try {
				op();
			} catch (err) {
				this.onMediaEvent?.({
					kind: 'sb',
					msId: entry.msId,
					sbId: entry.sbId,
					type: 'error',
					errorName: ViewportHost.extractErrorName(err),
					message: err instanceof Error ? err.message : String(err),
					buffered: this.extractBufferedRanges(entry.sb),
				});
				break;
			}
		}
	}

	private queuePendingMediaCommand(
		nodeId: number,
		cmd: Record<string, unknown>,
	): void {
		let queue = this.pendingMediaCommands.get(nodeId);
		if (!queue) {
			if (this.pendingMediaCommands.size >= 64) {
				let drop = 8;
				for (const oldest of this.pendingMediaCommands.keys()) {
					this.pendingMediaCommands.delete(oldest);
					if (--drop === 0) break;
				}
			}
			queue = [];
			this.pendingMediaCommands.set(nodeId, queue);
		}
		if (queue.length >= 32) {
			queue.shift();
		}
		queue.push(cmd);
	}

	handleMediaCommand(cmd: Record<string, unknown>): void {
		if (this.disposed || !cmd || typeof cmd !== 'object') return;
		const kind = String(cmd.type ?? cmd.cmd ?? cmd.action ?? cmd.op ?? '');

		switch (kind) {
			case 'ms_create': {
				if (
					typeof MediaSource !== 'function' ||
					typeof URL === 'undefined' ||
					typeof URL.createObjectURL !== 'function'
				) {
					return;
				}
				const msId = Number(cmd.msId);
				if (!Number.isFinite(msId)) return;
				const prevBlob = this.mediaSourceBlobUrls.get(msId);
				if (prevBlob) {
					this.mediaSourceBlobUrls.delete(msId);
					this.revokeBlobUrlSafe(prevBlob);
				}
				const prevCleanups = this.mediaSourceCleanups.get(msId);
				if (prevCleanups) {
					for (const unbind of prevCleanups) unbind();
					this.mediaSourceCleanups.delete(msId);
				}
				this.pendingMsOpenOps.delete(msId);
				for (const [sbId, entry] of this.sourceBuffers) {
					if (entry.msId !== msId) continue;
					entry.queue.length = 0;
					entry.queueHead = 0;
					for (const unbind of entry.cleanup) unbind();
					this.sourceBuffers.delete(sbId);
					this.pendingSbIds.delete(sbId);
					this.pendingSbCommands.delete(sbId);
				}
				const ms = new MediaSource();
				this.mediaSources.set(msId, ms);
				const blobUrl = URL.createObjectURL(ms);
				this.mediaSourceBlobUrls.set(msId, blobUrl);
				const cleanups: Array<() => void> = [];
				for (const evType of [
					'sourceopen',
					'sourceended',
					'sourceclose',
				] as const) {
					const fn = (): void => {
						if (this.disposed) return;
						if (evType === 'sourceopen') {
							const ops = this.pendingMsOpenOps.get(msId);
							if (ops) {
								this.pendingMsOpenOps.delete(msId);
								for (let i = 0; i < ops.length; i++) {
									ops[i]();
								}
							}
						}
						this.onMediaEvent?.({
							kind: 'ms',
							msId,
							type: evType,
							readyState: ms.readyState,
						});
					};
					ms.addEventListener(evType, fn);
					cleanups.push(() => {
						try {
							ms.removeEventListener(evType, fn);
						} catch {
							// Ignore MediaSource listener cleanup errors.
						}
					});
				}
				this.mediaSourceCleanups.set(msId, cleanups);
				const pendingAttaches = this.pendingMsAttachCommands.get(msId);
				if (pendingAttaches) {
					this.pendingMsAttachCommands.delete(msId);
					for (let i = 0; i < pendingAttaches.length; i++) {
						this.handleMediaCommand(pendingAttaches[i]);
					}
				}
				return;
			}
			case 'ms_add_sb': {
				const msId = Number(cmd.msId);
				const sbId = Number(cmd.sbId);
				const mimeType = String(cmd.mimeType ?? '');
				const ms = this.mediaSources.get(msId);
				if (!ms || !Number.isFinite(sbId) || !mimeType) return;
				if (ms.readyState !== 'open') {
					this.pendingSbIds.add(sbId);
					let ops = this.pendingMsOpenOps.get(msId);
					if (!ops) {
						ops = [];
						this.pendingMsOpenOps.set(msId, ops);
					}
					ops.push(() => this.attachSourceBufferNow(msId, sbId, mimeType, ms));
					return;
				}
				this.attachSourceBufferNow(msId, sbId, mimeType, ms);
				return;
			}
			case 'ms_append': {
				const sbId = Number(cmd.sbId);
				const entry = this.sourceBuffers.get(sbId);
				if (!entry) {
					if (this.pendingSbIds.has(sbId)) {
						let list = this.pendingSbCommands.get(sbId);
						if (!list) {
							list = [];
							this.pendingSbCommands.set(sbId, list);
						}
						list.push(cmd);
					}
					return;
				}
				const raw = cmd.data;
				let bytes: Uint8Array | null = null;
				if (raw instanceof Uint8Array) {
					bytes = raw;
				} else if (raw instanceof ArrayBuffer) {
					bytes = new Uint8Array(raw);
				} else if (ArrayBuffer.isView(raw)) {
					bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
				}
				if (!bytes) return;
				const payload = bytes;
				const op = (): void => {
					entry.sb.appendBuffer(payload as BufferSource);
				};
				if (entry.sb.updating || entry.queue.length > 0) {
					entry.queue.push(op);
				} else {
					try {
						op();
					} catch (err) {
						this.onMediaEvent?.({
							kind: 'sb',
							msId: entry.msId,
							sbId: entry.sbId,
							type: 'error',
							errorName: ViewportHost.extractErrorName(err),
							message: err instanceof Error ? err.message : String(err),
							buffered: this.extractBufferedRanges(entry.sb),
						});
					}
				}
				return;
			}
			case 'ms_remove': {
				const sbId = Number(cmd.sbId);
				const entry = this.sourceBuffers.get(sbId);
				const start = Number(cmd.start);
				const end = Number(cmd.end);
				if (!entry) {
					if (this.pendingSbIds.has(sbId)) {
						let list = this.pendingSbCommands.get(sbId);
						if (!list) {
							list = [];
							this.pendingSbCommands.set(sbId, list);
						}
						list.push(cmd);
					}
					return;
				}
				if (!Number.isFinite(start) || !Number.isFinite(end)) return;
				const op = (): void => {
					entry.sb.remove(start, end);
				};
				if (entry.sb.updating || entry.queue.length > 0) {
					entry.queue.push(op);
				} else {
					try {
						op();
					} catch (err) {
						this.onMediaEvent?.({
							kind: 'sb',
							msId: entry.msId,
							sbId: entry.sbId,
							type: 'error',
							errorName: ViewportHost.extractErrorName(err),
							message: err instanceof Error ? err.message : String(err),
							buffered: this.extractBufferedRanges(entry.sb),
						});
					}
				}
				return;
			}
			case 'ms_end': {
				const msId = Number(cmd.msId);
				const ms = this.mediaSources.get(msId);
				if (!ms) return;
				if (ms.readyState === 'closed') {
					let ops = this.pendingMsOpenOps.get(msId);
					if (!ops) {
						ops = [];
						this.pendingMsOpenOps.set(msId, ops);
					}
					ops.push(() => this.handleMediaCommand(cmd));
					return;
				}
				const errReason =
					cmd.error === 'network' || cmd.error === 'decode'
						? cmd.error
						: undefined;
				let busyEntry: {
					sb: SourceBuffer;
					queue: Array<() => void>;
				} | null = null;
				for (const entry of this.sourceBuffers.values()) {
					if (
						entry.msId === msId &&
						(entry.sb.updating || entry.queue.length > 0)
					) {
						busyEntry = entry;
					}
				}
				const endOp = (): void => {
					if (ms.readyState === 'open') {
						ms.endOfStream(errReason);
					}
				};
				if (busyEntry) {
					busyEntry.queue.push(endOp);
				} else {
					try {
						endOp();
					} catch {
						// Ignore InvalidStateError if MediaSource closed concurrently.
					}
				}
				return;
			}
			case 'ms_duration': {
				const msId = Number(cmd.msId);
				const ms = this.mediaSources.get(msId);
				const duration = Number(cmd.duration);
				if (!ms || Number.isNaN(duration) || duration < 0) return;
				if (ms.readyState === 'closed') {
					let ops = this.pendingMsOpenOps.get(msId);
					if (!ops) {
						ops = [];
						this.pendingMsOpenOps.set(msId, ops);
					}
					ops.push(() => this.handleMediaCommand(cmd));
					return;
				}
				try {
					ms.duration = duration;
				} catch {
					// Ignore if MediaSource is not open.
				}
				return;
			}
			case 'ms_abort': {
				const sbId = Number(cmd.sbId);
				const entry = this.sourceBuffers.get(sbId);
				if (!entry) {
					if (this.pendingSbIds.has(sbId)) {
						let list = this.pendingSbCommands.get(sbId);
						if (!list) {
							list = [];
							this.pendingSbCommands.set(sbId, list);
						}
						list.push(cmd);
					}
					return;
				}
				entry.queue.length = 0;
				entry.queueHead = 0;
				try {
					entry.sb.abort();
				} catch {
					// Ignore if MediaSource is closed.
				}
				return;
			}
			case 'ms_remove_sb': {
				const msId = Number(cmd.msId);
				const sbId = Number(cmd.sbId);
				this.pendingSbIds.delete(sbId);
				this.pendingSbCommands.delete(sbId);
				const entry = this.sourceBuffers.get(sbId);
				const ms = this.mediaSources.get(msId);
				if (entry) {
					entry.queue.length = 0;
					entry.queueHead = 0;
					for (const unbind of entry.cleanup) unbind();
					this.sourceBuffers.delete(sbId);
					if (ms && typeof ms.removeSourceBuffer === 'function') {
						try {
							ms.removeSourceBuffer(entry.sb);
						} catch {
							// Ignore if MediaSource is closed or buffer already removed.
						}
					}
				}
				return;
			}
			case 'ms_change_type': {
				const sbId = Number(cmd.sbId);
				const mimeType = String(cmd.mimeType ?? '');
				const entry = this.sourceBuffers.get(sbId);
				if (!entry) {
					if (this.pendingSbIds.has(sbId)) {
						let list = this.pendingSbCommands.get(sbId);
						if (!list) {
							list = [];
							this.pendingSbCommands.set(sbId, list);
						}
						list.push(cmd);
					}
					return;
				}
				if (!mimeType) return;
				const sbAny = entry.sb as SourceBuffer & {
					changeType?: (t: string) => void;
				};
				if (typeof sbAny.changeType === 'function') {
					try {
						sbAny.changeType(mimeType);
					} catch {
						// Ignore unsupported changeType error.
					}
				}
				return;
			}
			case 'ms_sb_prop': {
				const sbId = Number(cmd.sbId);
				const entry = this.sourceBuffers.get(sbId);
				if (!entry) {
					if (this.pendingSbIds.has(sbId)) {
						let list = this.pendingSbCommands.get(sbId);
						if (!list) {
							list = [];
							this.pendingSbCommands.set(sbId, list);
						}
						list.push(cmd);
					}
					return;
				}
				const prop = String(cmd.prop ?? '');
				const val = cmd.value;
				const op = (): void => {
					const sbAny = entry.sb as unknown as Record<string, unknown>;
					switch (prop) {
						case 'mode':
							if (val === 'segments' || val === 'sequence') {
								sbAny.mode = val;
							}
							break;
						case 'timestampOffset': {
							const n = Number(val);
							if (Number.isFinite(n)) sbAny.timestampOffset = n;
							break;
						}
						case 'appendWindowStart': {
							const n = Number(val);
							if (Number.isFinite(n) && n >= 0) sbAny.appendWindowStart = n;
							break;
						}
						case 'appendWindowEnd': {
							const n = Number(val);
							if (n === Infinity || (Number.isFinite(n) && n > 0)) {
								sbAny.appendWindowEnd = n;
							}
							break;
						}
					}
				};
				if (entry.sb.updating || entry.queue.length > 0) {
					entry.queue.push(op);
				} else {
					try {
						op();
					} catch {
						// Ignore InvalidStateError if SourceBuffer is updating or detached.
					}
				}
				return;
			}
			case 'media_attach_ms': {
				const nodeId = Number(cmd.nodeId);
				const msId = Number(cmd.msId);
				const blobUrl = this.mediaSourceBlobUrls.get(msId);
				const el = this.resolveMediaElement(nodeId);
				if (!blobUrl) {
					if (Number.isFinite(msId)) {
						let list = this.pendingMsAttachCommands.get(msId);
						if (!list) {
							if (this.pendingMsAttachCommands.size >= 64) {
								let drop = 8;
								for (const oldest of this.pendingMsAttachCommands.keys()) {
									this.pendingMsAttachCommands.delete(oldest);
									if (--drop === 0) break;
								}
							}
							list = [];
							this.pendingMsAttachCommands.set(msId, list);
						}
						if (list.length >= 16) list.shift();
						list.push(cmd);
					}
					return;
				}
				if (!el) {
					if (Number.isFinite(nodeId) && nodeId > 0) {
						this.queuePendingMediaCommand(nodeId, cmd);
					}
					return;
				}
				const elWithSrc = el as unknown as { src: string };
				if (elWithSrc.src === blobUrl) {
					if (this.nodeAttachedMs.get(nodeId) !== msId) {
						this.nodeAttachedMs.set(nodeId, msId);
						this.mediaNodeIds.add(nodeId);
						this.bindMediaElementListeners(nodeId, el);
					}
					return;
				}
				this.bumpAttrGen(nodeId, 'media_src');
				this.bumpAttrGen(nodeId, 'src');
				this.nodeAttachedMs.set(nodeId, msId);
				this.mediaNodeIds.add(nodeId);
				this.bindMediaElementListeners(nodeId, el);
				this.priorityLayoutNodeIds.add(nodeId);
				this.queueMediaAncestorsPriority(el);
				if (!this.renderBlocked && (this.geometryCache || this.onLayoutSync)) {
					this.syncDirtyLayouts(true);
				}
				elWithSrc.src = blobUrl;
				return;
			}
			case 'media_play': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) {
					if (Number.isFinite(nodeId) && nodeId > 0) {
						this.pendingPlayMediaNodeIds.add(nodeId);
						this.queuePendingMediaCommand(nodeId, cmd);
					}
					return;
				}
				this.mediaNodeIds.add(nodeId);
				this.bindMediaElementListeners(nodeId, el);
				this.priorityLayoutNodeIds.add(nodeId);
				this.queueMediaAncestorsPriority(el);
				if (!this.renderBlocked && (this.geometryCache || this.onLayoutSync)) {
					this.syncDirtyLayouts(true);
				}
				const mediaEl = el as unknown as {
					play?: () => Promise<void>;
					muted?: boolean;
					volume?: number;
				};
				if (typeof mediaEl.play === 'function') {
					let playResult: Promise<void>;
					try {
						playResult = Promise.resolve(mediaEl.play());
					} catch {
						this.pendingPlayMediaNodeIds.delete(nodeId);
						return;
					}
					void playResult.then(
						() => {
							this.pendingPlayMediaNodeIds.delete(nodeId);
						},
						(err: unknown) => {
							const errName = (err as { name?: string } | null)?.name;
							if (
								errName === 'NotAllowedError' &&
								!this.hasUserGesture &&
								!mediaEl.muted
							) {
								this.pendingPlayMediaNodeIds.add(nodeId);
								this.autoplayMutedMediaNodeIds.add(nodeId);
								this.deferredUnmuteMediaNodeIds.delete(nodeId);
								try {
									mediaEl.muted = true;
									this.onMediaEvent?.({
										kind: 'media',
										nodeId,
										type: 'volumechange',
										state: {
											muted: true,
											volume:
												typeof mediaEl.volume === 'number' ? mediaEl.volume : 1,
										},
									});
									void Promise.resolve(mediaEl.play?.()).then(
										() => {
											this.pendingPlayMediaNodeIds.delete(nodeId);
										},
										() => {
											this.pendingPlayMediaNodeIds.delete(nodeId);
										},
									);
								} catch {
									this.pendingPlayMediaNodeIds.delete(nodeId);
								}
							} else if (errName === 'AbortError') {
								this.pendingPlayMediaNodeIds.add(nodeId);
							} else {
								this.pendingPlayMediaNodeIds.delete(nodeId);
							}
						},
					);
				}
				return;
			}
			case 'media_pause': {
				const nodeId = Number(cmd.nodeId);
				this.pendingPlayMediaNodeIds.delete(nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) {
					if (Number.isFinite(nodeId) && nodeId > 0) {
						this.queuePendingMediaCommand(nodeId, cmd);
					}
					return;
				}
				const mediaEl = el as unknown as { pause?: () => void };
				if (typeof mediaEl.pause === 'function') {
					mediaEl.pause();
				}
				return;
			}
			case 'media_seek': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				const time = Number(cmd.currentTime ?? cmd.time);
				if (!el) {
					if (Number.isFinite(nodeId) && nodeId > 0 && Number.isFinite(time)) {
						this.queuePendingMediaCommand(nodeId, cmd);
					}
					return;
				}
				if (!Number.isFinite(time)) return;
				(el as unknown as { currentTime: number }).currentTime = Math.max(
					0,
					time,
				);
				return;
			}
			case 'media_load': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) {
					if (Number.isFinite(nodeId) && nodeId > 0) {
						this.queuePendingMediaCommand(nodeId, cmd);
					}
					return;
				}
				this.mediaNodeIds.add(nodeId);
				this.bindMediaElementListeners(nodeId, el);
				this.priorityLayoutNodeIds.add(nodeId);
				this.queueMediaAncestorsPriority(el);
				if (!this.renderBlocked && (this.geometryCache || this.onLayoutSync)) {
					this.syncDirtyLayouts(true);
				}
				const mediaEl = el as unknown as { load?: () => void };
				if (typeof mediaEl.load === 'function') {
					mediaEl.load();
				}
				return;
			}
			case 'media_set_prop': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) {
					if (Number.isFinite(nodeId) && nodeId > 0) {
						this.queuePendingMediaCommand(nodeId, cmd);
					}
					return;
				}
				const prop = String(cmd.prop ?? cmd.name ?? '');
				const val = cmd.value;
				const mediaEl = el as unknown as Record<string, unknown>;
				switch (prop) {
					case 'muted': {
						const nextMuted = Boolean(val);
						if (nextMuted) {
							this.autoplayMutedMediaNodeIds.delete(nodeId);
							this.deferredUnmuteMediaNodeIds.delete(nodeId);
							mediaEl.muted = true;
						} else if (
							!this.hasUserGesture &&
							this.autoplayMutedMediaNodeIds.has(nodeId)
						) {
							// Keep autoplay-muted elements muted until a user gesture so
							// Chrome does not pause playback with "Unmuting failed and the
							// element was paused instead".
							this.deferredUnmuteMediaNodeIds.add(nodeId);
							mediaEl.muted = true;
							this.onMediaEvent?.({
								kind: 'media',
								nodeId,
								type: 'volumechange',
								state: {
									muted: true,
									volume:
										typeof mediaEl.volume === 'number' ? mediaEl.volume : 1,
								},
							});
						} else {
							this.autoplayMutedMediaNodeIds.delete(nodeId);
							this.deferredUnmuteMediaNodeIds.delete(nodeId);
							mediaEl.muted = false;
						}
						break;
					}
					case 'loop':
					case 'controls':
					case 'autoplay':
						mediaEl[prop] = Boolean(val);
						break;
					case 'volume': {
						const v = Number(val);
						if (Number.isFinite(v) && v >= 0 && v <= 1) {
							mediaEl.volume = v;
						}
						break;
					}
					case 'playbackRate': {
						const r = Number(val);
						if (Number.isFinite(r)) {
							mediaEl.playbackRate = r;
						}
						break;
					}
					case 'src': {
						const rawSrc = val === null || val === undefined ? '' : String(val);
						if (!isSafeUrlAttrValue(rawSrc)) return;
						if (rawSrc) {
							const compactLower =
								stripAsciiControlAndSpace(rawSrc).toLowerCase();
							if (
								compactLower.startsWith('blob:') &&
								(this.nodeAttachedMs.has(nodeId) ||
									!this.isHostOwnedBlobUrl(rawSrc))
							) {
								// Preserve host MediaSource blob URLs attached via media_attach_ms
								// and ignore synthetic/cross-origin worker blob: URLs on media elements.
								return;
							}
						}
						this.bumpAttrGen(nodeId, 'media_src');
						this.bumpAttrGen(nodeId, 'src');
						this.nodeAttachedMs.delete(nodeId);
						let resolvedSrc = rawSrc;
						if (rawSrc) {
							const compactLower =
								stripAsciiControlAndSpace(rawSrc).toLowerCase();
							if (!isBlobDataOrHash(compactLower)) {
								if (this.resolveUrl) {
									const next = this.resolveUrl(rawSrc, this.baseUrl);
									if (
										!next ||
										next === 'about:invalid' ||
										!isSafeUrlAttrValue(next)
									) {
										return;
									}
									resolvedSrc = next;
								} else if (this.loadAssetBlobUrl) {
									const absUrl = this.resolveAbsUrl(rawSrc);
									if (
										!isSafeUrlAttrValue(absUrl) ||
										absUrl === 'about:invalid'
									) {
										return;
									}
									if (
										absUrl.startsWith('http://') ||
										absUrl.startsWith('https://')
									) {
										const cached = this.resolvedBlobUrls.get(absUrl);
										if (cached) {
											resolvedSrc = cached;
										} else {
											const { key, gen } = this.bumpAttrGen(
												nodeId,
												'media_src',
											);
											void this.fetchAssetBlobUrlDeduped(absUrl).then(
												(blobUrl) => {
													if (
														!blobUrl ||
														this.disposed ||
														this.attrResolveGen.get(key) !== gen ||
														this.resolveMediaElement(nodeId) !== el
													) {
														return;
													}
													this.setResolvedBlobUrl(absUrl, blobUrl);
													this.mediaNodeIds.add(nodeId);
													this.bindMediaElementListeners(nodeId, el);
													mediaEl.src = blobUrl;
												},
											);
											return;
										}
									} else {
										resolvedSrc = absUrl;
									}
								} else {
									const absUrl = this.resolveAbsUrl(rawSrc);
									if (
										absUrl.startsWith('http://') ||
										absUrl.startsWith('https://')
									) {
										return;
									}
									resolvedSrc = absUrl;
								}
							}
						}
						this.mediaNodeIds.add(nodeId);
						this.bindMediaElementListeners(nodeId, el);
						mediaEl.src = resolvedSrc;
						if (resolvedSrc === '') {
							try {
								el.removeAttribute('src');
							} catch {
								// Ignore if host element lacks removeAttribute.
							}
						}
						break;
					}
				}
				return;
			}
			case 'SET_POINTER_CAPTURE': {
				const nodeId = Number(cmd.nodeId);
				const pointerId = Math.trunc(Number(cmd.pointerId));
				if (
					!Number.isFinite(nodeId) ||
					nodeId < 0 ||
					!Number.isFinite(pointerId)
				) {
					return;
				}
				const el = this.nodes.get(nodeId) as
					| (HostDOMElementLike & {
							setPointerCapture?: (id: number) => void;
					  })
					| undefined;
				if (!el) return;
				this.activeCapturedPointers.set(pointerId, nodeId);
				if (typeof el.setPointerCapture === 'function') {
					try {
						el.setPointerCapture(pointerId);
					} catch {
						// Ignore NotFoundError/InvalidPointerId on synthetic or inactive pointers.
					}
				}
				return;
			}
			case 'RELEASE_POINTER_CAPTURE': {
				const nodeId = Number(cmd.nodeId);
				const pointerId = Math.trunc(Number(cmd.pointerId));
				if (!Number.isFinite(pointerId)) return;
				const current = this.activeCapturedPointers.get(pointerId);
				if (
					!Number.isFinite(nodeId) ||
					current === undefined ||
					current === nodeId
				) {
					this.activeCapturedPointers.delete(pointerId);
				}
				const targetId =
					Number.isFinite(nodeId) && nodeId >= 0 ? nodeId : current;
				const el =
					targetId !== undefined
						? (this.nodes.get(targetId) as
								| (HostDOMElementLike & {
										releasePointerCapture?: (id: number) => void;
								  })
								| undefined)
						: undefined;
				if (el && typeof el.releasePointerCapture === 'function') {
					try {
						el.releasePointerCapture(pointerId);
					} catch {
						// Ignore NotFoundError when native capture is already released.
					}
				}
				return;
			}
			case 'pointer_lock': {
				const nodeId = Number(cmd.nodeId);
				this.requestPointerLockForNode(nodeId, cmd.options, false);
				return;
			}
			case 'pointer_unlock': {
				this.pendingPointerLockRequest = null;
				this.lastRequestedPointerLockNodeId = null;
				const doc = this.hostDoc as unknown as {
					exitPointerLock?: () => unknown;
				};
				if (typeof doc.exitPointerLock === 'function') {
					try {
						doc.exitPointerLock();
					} catch {
						// Ignore if pointer lock is not active.
					}
				}
				return;
			}
			case 'fullscreen_enter': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) return;
				const req = (
					el as unknown as { requestFullscreen?: (opts?: unknown) => unknown }
				).requestFullscreen;
				if (typeof req === 'function') {
					try {
						const res =
							cmd.options !== undefined
								? req.call(el, cmd.options)
								: req.call(el);
						if (res && typeof (res as Promise<unknown>).catch === 'function') {
							void (res as Promise<unknown>).catch(() => {});
						}
					} catch {
						// Ignore SecurityError / gesture errors when fullscreen is disallowed.
					}
				}
				return;
			}
			case 'fullscreen_exit': {
				const doc = this.hostDoc as unknown as {
					exitFullscreen?: () => unknown;
				};
				if (typeof doc.exitFullscreen === 'function') {
					try {
						const res = doc.exitFullscreen();
						if (res && typeof (res as Promise<unknown>).catch === 'function') {
							void (res as Promise<unknown>).catch(() => {});
						}
					} catch {
						// Ignore if document is not in fullscreen.
					}
				}
				return;
			}
			case 'scroll_to': {
				if (this.pending.length > 0 || this.sheetsDirty) {
					this.flush();
				}
				const nodeId = Number(cmd.nodeId ?? 0);
				if (!Number.isFinite(nodeId) || nodeId < 0) return;
				const left =
					typeof cmd.left === 'number' && Number.isFinite(cmd.left)
						? Math.max(0, cmd.left)
						: undefined;
				const top =
					typeof cmd.top === 'number' && Number.isFinite(cmd.top)
						? Math.max(0, cmd.top)
						: undefined;
				if (left === undefined && top === undefined) return;
				let targetEl: HostDOMElementLike | undefined;
				if (nodeId === 0 || this.rootRoles.get(nodeId) === this.htmlClass) {
					targetEl = this.rootEl;
				} else if (this.rootRoles.get(nodeId) === this.bodyClass) {
					const bodyNode = this.nodes.get(nodeId) as
						| (HostDOMElementLike & {
								scrollHeight?: number;
								clientHeight?: number;
								scrollWidth?: number;
								clientWidth?: number;
						  })
						| undefined;
					let bodyIsIndependentScroller = false;
					if (
						bodyNode &&
						!(
							typeof bodyNode.hasAttribute === 'function' &&
							bodyNode.hasAttribute('data-vdom-overflow-propagated')
						)
					) {
						let ox = 'visible';
						let oy = 'visible';
						try {
							if (typeof getComputedStyle === 'function') {
								const cs = getComputedStyle(bodyNode as unknown as Element);
								ox = cs.overflowX || 'visible';
								oy = cs.overflowY || 'visible';
							}
						} catch {
							// ignore
						}
						const canScroll =
							ox === 'auto' ||
							ox === 'scroll' ||
							oy === 'auto' ||
							oy === 'scroll';
						const hasOverflow =
							(bodyNode.scrollHeight ?? 0) > (bodyNode.clientHeight ?? 0) ||
							(bodyNode.scrollWidth ?? 0) > (bodyNode.clientWidth ?? 0);
						bodyIsIndependentScroller = canScroll && hasOverflow;
					}
					targetEl = bodyIsIndependentScroller ? bodyNode : this.rootEl;
				} else {
					const node = this.nodes.get(nodeId);
					if (node && node.nodeType === 1) {
						targetEl = node as HostDOMElementLike;
					}
				}
				if (!targetEl) return;
				const behavior =
					typeof cmd.behavior === 'string' ? cmd.behavior : undefined;
				const scrollable = targetEl as HostDOMElementLike & {
					scrollTo?: (opts: {
						left?: number;
						top?: number;
						behavior?: string;
					}) => void;
				};
				if (
					behavior === 'smooth' &&
					typeof scrollable.scrollTo === 'function'
				) {
					try {
						const scrollOpts: {
							left?: number;
							top?: number;
							behavior?: string;
						} = { behavior };
						if (left !== undefined) scrollOpts.left = left;
						if (top !== undefined) scrollOpts.top = top;
						scrollable.scrollTo(scrollOpts);
						for (const obsId of this.observedLayoutNodeIds) {
							this.dirtyLayoutNodeIds.add(obsId);
						}
						for (const mediaId of this.mediaNodeIds) {
							this.priorityLayoutNodeIds.add(mediaId);
						}
						this.scheduleFlush();
						return;
					} catch {
						// fall through to direct property assignment
					}
				}
				if (left !== undefined) targetEl.scrollLeft = left;
				if (top !== undefined) targetEl.scrollTop = top;
				for (const obsId of this.observedLayoutNodeIds) {
					this.dirtyLayoutNodeIds.add(obsId);
				}
				for (const mediaId of this.mediaNodeIds) {
					this.priorityLayoutNodeIds.add(mediaId);
				}
				this.scheduleFlush();
				return;
			}
			case 'scroll_into_view': {
				if (this.pending.length > 0 || this.sheetsDirty) {
					this.flush();
				}
				const nodeId = Number(cmd.nodeId ?? -1);
				if (!Number.isFinite(nodeId) || nodeId <= 0) return;
				const node = this.nodes.get(nodeId);
				if (!node || node.nodeType !== 1) return;
				const el = node as HostDOMElementLike & {
					scrollIntoView?: (arg?: unknown) => void;
				};
				if (typeof el.scrollIntoView !== 'function') return;
				try {
					if (typeof cmd.arg === 'boolean') {
						el.scrollIntoView(cmd.arg);
					} else if (cmd.arg && typeof cmd.arg === 'object') {
						const raw = cmd.arg as Record<string, unknown>;
						const opts: Record<string, string> = {};
						if (
							raw.behavior === 'auto' ||
							raw.behavior === 'instant' ||
							raw.behavior === 'smooth'
						) {
							opts.behavior = raw.behavior;
						}
						if (
							raw.block === 'start' ||
							raw.block === 'center' ||
							raw.block === 'end' ||
							raw.block === 'nearest'
						) {
							opts.block = raw.block;
						}
						if (
							raw.inline === 'start' ||
							raw.inline === 'center' ||
							raw.inline === 'end' ||
							raw.inline === 'nearest'
						) {
							opts.inline = raw.inline;
						}
						el.scrollIntoView(opts);
					} else {
						el.scrollIntoView();
					}
				} catch {
					// Ignore scrollIntoView errors in mock/detached environments.
				}
				for (const obsId of this.observedLayoutNodeIds) {
					this.dirtyLayoutNodeIds.add(obsId);
				}
				for (const mediaId of this.mediaNodeIds) {
					this.priorityLayoutNodeIds.add(mediaId);
				}
				this.scheduleFlush();
				return;
			}
			case 'audio_ctx_create': {
				const ctxId = Number(cmd.ctxId);
				if (!Number.isFinite(ctxId)) return;
				this.cleanupHostAudioContext(ctxId);
				const hostGlobal = globalThis as {
					AudioContext?: typeof AudioContext;
					webkitAudioContext?: typeof AudioContext;
				};
				const AudioCtxCtor =
					hostGlobal.AudioContext ?? hostGlobal.webkitAudioContext;
				if (typeof AudioCtxCtor !== 'function') return;
				let ctx: AudioContext | null;
				const opts: AudioContextOptions = {};
				if (
					typeof cmd.sampleRate === 'number' &&
					Number.isFinite(cmd.sampleRate) &&
					cmd.sampleRate > 0
				) {
					opts.sampleRate = cmd.sampleRate;
				}
				if (cmd.latencyHint !== undefined) {
					opts.latencyHint = cmd.latencyHint as AudioContextLatencyCategory;
				}
				try {
					let hasOpts = false;
					for (const k in opts) {
						if (Object.prototype.hasOwnProperty.call(opts, k)) {
							hasOpts = true;
							break;
						}
					}
					ctx = hasOpts ? new AudioCtxCtor(opts) : new AudioCtxCtor();
				} catch {
					try {
						ctx = new AudioCtxCtor();
					} catch {
						return;
					}
				}
				const entry: HostAudioContextEntry = {
					ctx,
					explicitlySuspended: false,
					buffers: new Map(),
					gains: new Map(),
					panners: new Map(),
					sources: new Map(),
					nodes: new Map(),
				};
				this.audioContexts.set(ctxId, entry);
				if (
					this.hasUserGesture &&
					ctx.state === 'suspended' &&
					typeof ctx.resume === 'function'
				) {
					try {
						const res = ctx.resume();
						if (res && typeof (res as Promise<unknown>).catch === 'function') {
							void (res as Promise<unknown>).catch(() => {});
						}
					} catch {
						// Ignore auto-resume errors.
					}
				}
				return;
			}
			case 'audio_ctx_resume': {
				const ctxId = Number(cmd.ctxId);
				const entry = this.audioContexts.get(ctxId);
				if (!entry || entry.ctx.state === 'closed') return;
				entry.explicitlySuspended = false;
				if (typeof entry.ctx.resume === 'function') {
					try {
						const res = entry.ctx.resume();
						if (res && typeof (res as Promise<unknown>).catch === 'function') {
							void (res as Promise<unknown>).catch(() => {});
						}
					} catch {
						// Ignore resume errors.
					}
				}
				return;
			}
			case 'audio_ctx_suspend': {
				const ctxId = Number(cmd.ctxId);
				const entry = this.audioContexts.get(ctxId);
				if (!entry || entry.ctx.state === 'closed') return;
				entry.explicitlySuspended = true;
				if (typeof entry.ctx.suspend === 'function') {
					try {
						const res = entry.ctx.suspend();
						if (res && typeof (res as Promise<unknown>).catch === 'function') {
							void (res as Promise<unknown>).catch(() => {});
						}
					} catch {
						// Ignore suspend errors.
					}
				}
				return;
			}
			case 'audio_ctx_close': {
				const ctxId = Number(cmd.ctxId);
				this.cleanupHostAudioContext(ctxId);
				return;
			}
			case 'audio_decode': {
				const ctxId = Number(cmd.ctxId);
				const bufferId = Number(cmd.bufferId);
				const entry = this.audioContexts.get(ctxId);
				if (!entry || !Number.isFinite(bufferId)) return;
				const raw = cmd.data;
				let ab: ArrayBuffer | null = null;
				if (raw instanceof ArrayBuffer) {
					ab = raw;
				} else if (raw instanceof Uint8Array) {
					ab = raw.buffer.slice(
						raw.byteOffset,
						raw.byteOffset + raw.byteLength,
					) as ArrayBuffer;
				} else if (ArrayBuffer.isView(raw)) {
					ab = raw.buffer.slice(
						raw.byteOffset,
						raw.byteOffset + raw.byteLength,
					) as ArrayBuffer;
				}
				if (!ab || typeof entry.ctx.decodeAudioData !== 'function') return;
				try {
					void Promise.resolve(entry.ctx.decodeAudioData(ab))
						.then((decoded) => {
							if (
								this.disposed ||
								this.audioContexts.get(ctxId) !== entry ||
								!decoded
							) {
								return;
							}
							entry.buffers.set(bufferId, decoded);
							this.onMediaEvent?.({
								kind: 'audio',
								type: 'audio_decoded',
								ctxId,
								bufferId,
								duration: decoded.duration,
								length: decoded.length,
								numberOfChannels: decoded.numberOfChannels,
								sampleRate: decoded.sampleRate,
							});
						})
						.catch((err) => {
							if (this.disposed || this.audioContexts.get(ctxId) !== entry) {
								return;
							}
							this.onMediaEvent?.({
								kind: 'audio',
								type: 'audio_decode_error',
								ctxId,
								bufferId,
								message: err instanceof Error ? err.message : String(err),
							});
						});
				} catch (err) {
					this.onMediaEvent?.({
						kind: 'audio',
						type: 'audio_decode_error',
						ctxId,
						bufferId,
						message: err instanceof Error ? err.message : String(err),
					});
				}
				return;
			}
			case 'audio_play_buffer': {
				const ctxId = Number(cmd.ctxId);
				const nodeId = Number(cmd.nodeId);
				const bufferId = Number(cmd.bufferId);
				const entry = this.audioContexts.get(ctxId);
				if (!entry || entry.ctx.state === 'closed') return;
				let hostBuf = entry.buffers.get(bufferId);
				if (
					!hostBuf &&
					Array.isArray(cmd.channels) &&
					cmd.channels.length > 0 &&
					typeof cmd.length === 'number' &&
					typeof cmd.sampleRate === 'number' &&
					typeof entry.ctx.createBuffer === 'function'
				) {
					try {
						const chCount = cmd.channels.length;
						const len = Math.max(1, Math.floor(cmd.length));
						const sr = cmd.sampleRate;
						const created = entry.ctx.createBuffer(chCount, len, sr);
						for (let ch = 0; ch < chCount; ch++) {
							const rawCh = cmd.channels[ch];
							let f32: Float32Array | null = null;
							if (rawCh instanceof Float32Array) {
								f32 = rawCh;
							} else if (rawCh instanceof Uint8Array) {
								const aligned =
									rawCh.byteOffset % 4 === 0
										? rawCh.buffer
										: rawCh.slice().buffer;
								const off = rawCh.byteOffset % 4 === 0 ? rawCh.byteOffset : 0;
								f32 = new Float32Array(
									aligned,
									off,
									Math.floor(rawCh.byteLength / 4),
								);
							} else if (ArrayBuffer.isView(rawCh)) {
								const u8 = new Uint8Array(
									rawCh.buffer.slice(
										rawCh.byteOffset,
										rawCh.byteOffset + rawCh.byteLength,
									),
								);
								f32 = new Float32Array(
									u8.buffer,
									0,
									Math.floor(u8.byteLength / 4),
								);
							}
							if (f32 && typeof created.copyToChannel === 'function') {
								created.copyToChannel(f32 as Float32Array<ArrayBuffer>, ch);
							} else if (f32 && typeof created.getChannelData === 'function') {
								created.getChannelData(ch).set(f32);
							}
						}
						hostBuf = created;
						entry.buffers.set(bufferId, created);
					} catch {
						hostBuf = undefined;
					}
				}
				if (!hostBuf || typeof entry.ctx.createBufferSource !== 'function') {
					return;
				}
				const src = entry.ctx.createBufferSource();
				src.buffer = hostBuf;
				if (typeof cmd.loop === 'boolean') src.loop = cmd.loop;
				if (
					typeof cmd.loopStart === 'number' &&
					Number.isFinite(cmd.loopStart)
				) {
					src.loopStart = cmd.loopStart;
				}
				if (typeof cmd.loopEnd === 'number' && Number.isFinite(cmd.loopEnd)) {
					src.loopEnd = cmd.loopEnd;
				}
				if (
					typeof cmd.playbackRate === 'number' &&
					Number.isFinite(cmd.playbackRate) &&
					src.playbackRate
				) {
					src.playbackRate.value = cmd.playbackRate;
				}
				if (
					typeof cmd.detune === 'number' &&
					Number.isFinite(cmd.detune) &&
					src.detune
				) {
					src.detune.value = cmd.detune;
				}
				this.connectAudioSourceChain(entry, src, cmd);
				if (Number.isFinite(nodeId)) {
					const prev = entry.sources.get(nodeId);
					if (prev) {
						try {
							prev.onended = null;
							prev.stop?.();
							prev.disconnect?.();
						} catch {
							// Ignore prior source cleanup errors.
						}
					}
					entry.sources.set(nodeId, src);
					src.onended = () => {
						if (entry.sources.get(nodeId) === src) {
							entry.sources.delete(nodeId);
						}
						try {
							src.disconnect?.();
						} catch {
							// Ignore disconnect errors.
						}
					};
				}
				const when =
					typeof cmd.when === 'number' && Number.isFinite(cmd.when)
						? Math.max(0, cmd.when)
						: 0;
				const offset =
					typeof cmd.offset === 'number' && Number.isFinite(cmd.offset)
						? Math.max(0, cmd.offset)
						: 0;
				try {
					if (
						typeof cmd.duration === 'number' &&
						Number.isFinite(cmd.duration)
					) {
						src.start(when, offset, Math.max(0, cmd.duration));
					} else {
						src.start(when, offset);
					}
				} catch {
					// If start() throws, onended will never fire; evict immediately.
					if (Number.isFinite(nodeId) && entry.sources.get(nodeId) === src) {
						entry.sources.delete(nodeId);
					}
					src.onended = null;
					try {
						src.disconnect?.();
					} catch {
						// Ignore disconnect errors.
					}
				}
				return;
			}
			case 'audio_osc_start': {
				const ctxId = Number(cmd.ctxId);
				const nodeId = Number(cmd.nodeId);
				const entry = this.audioContexts.get(ctxId);
				if (
					!entry ||
					entry.ctx.state === 'closed' ||
					typeof entry.ctx.createOscillator !== 'function'
				) {
					return;
				}
				const osc = entry.ctx.createOscillator();
				if (
					cmd.oscType === 'sine' ||
					cmd.oscType === 'square' ||
					cmd.oscType === 'sawtooth' ||
					cmd.oscType === 'triangle'
				) {
					osc.type = cmd.oscType;
				}
				if (
					typeof cmd.frequency === 'number' &&
					Number.isFinite(cmd.frequency) &&
					osc.frequency
				) {
					osc.frequency.value = cmd.frequency;
				}
				if (
					typeof cmd.detune === 'number' &&
					Number.isFinite(cmd.detune) &&
					osc.detune
				) {
					osc.detune.value = cmd.detune;
				}
				this.connectAudioSourceChain(entry, osc, cmd);
				if (Number.isFinite(nodeId)) {
					const prev = entry.sources.get(nodeId);
					if (prev) {
						try {
							prev.onended = null;
							prev.stop?.();
							prev.disconnect?.();
						} catch {
							// Ignore prior source cleanup errors.
						}
					}
					entry.sources.set(nodeId, osc);
					osc.onended = () => {
						if (entry.sources.get(nodeId) === osc) {
							entry.sources.delete(nodeId);
						}
						try {
							osc.disconnect?.();
						} catch {
							// Ignore disconnect errors.
						}
					};
				}
				const when =
					typeof cmd.when === 'number' && Number.isFinite(cmd.when)
						? Math.max(0, cmd.when)
						: 0;
				try {
					osc.start(when);
				} catch {
					// If start() throws, onended will never fire; evict immediately.
					if (Number.isFinite(nodeId) && entry.sources.get(nodeId) === osc) {
						entry.sources.delete(nodeId);
					}
					osc.onended = null;
					try {
						osc.disconnect?.();
					} catch {
						// Ignore disconnect errors.
					}
				}
				return;
			}
			case 'audio_osc_stop':
			case 'audio_buffer_stop': {
				const ctxId = Number(cmd.ctxId);
				const nodeId = Number(cmd.nodeId);
				const entry = this.audioContexts.get(ctxId);
				if (!entry) return;
				const src = entry.sources.get(nodeId);
				if (!src) return;
				const when =
					typeof cmd.when === 'number' && Number.isFinite(cmd.when)
						? Math.max(0, cmd.when)
						: 0;
				try {
					src.stop(when);
				} catch {
					// Ignore if source already stopped.
				}
				if (when === 0) {
					src.onended = null;
					entry.sources.delete(nodeId);
					try {
						src.disconnect?.();
					} catch {
						// Ignore disconnect errors.
					}
				}
				return;
			}
			case 'audio_gain_set': {
				const ctxId = Number(cmd.ctxId);
				const nodeId = Number(cmd.nodeId);
				const entry = this.audioContexts.get(ctxId);
				if (
					!entry ||
					entry.ctx.state === 'closed' ||
					!Number.isFinite(nodeId) ||
					typeof entry.ctx.createGain !== 'function'
				) {
					return;
				}
				let gainNode = entry.gains.get(nodeId);
				if (!gainNode) {
					gainNode = entry.ctx.createGain();
					entry.gains.set(nodeId, gainNode);
					entry.nodes.set(nodeId, gainNode);
				}
				this.applyHostAudioParam(gainNode.gain, cmd.value ?? cmd.gain, cmd);
				return;
			}
			case 'audio_panner_set': {
				const ctxId = Number(cmd.ctxId);
				const nodeId = Number(cmd.nodeId);
				const entry = this.audioContexts.get(ctxId);
				if (
					!entry ||
					entry.ctx.state === 'closed' ||
					!Number.isFinite(nodeId)
				) {
					return;
				}
				const isSpatial =
					cmd.kind === 'spatial' ||
					cmd.positionX !== undefined ||
					cmd.panningModel !== undefined;
				let panner = entry.panners.get(nodeId);
				if (!panner) {
					if (isSpatial && typeof entry.ctx.createPanner === 'function') {
						panner = entry.ctx.createPanner();
					} else if (
						!isSpatial &&
						typeof entry.ctx.createStereoPanner === 'function'
					) {
						panner = entry.ctx.createStereoPanner();
					} else {
						return;
					}
					entry.panners.set(nodeId, panner);
					entry.nodes.set(nodeId, panner);
				}
				if ('pan' in panner && !isSpatial) {
					this.applyHostAudioParam(panner.pan, cmd.pan ?? cmd.value, cmd);
				} else if ('positionX' in panner) {
					const spatial = panner;
					if (
						cmd.panningModel === 'equalpower' ||
						cmd.panningModel === 'HRTF'
					) {
						spatial.panningModel = cmd.panningModel;
					}
					if (
						cmd.distanceModel === 'linear' ||
						cmd.distanceModel === 'inverse' ||
						cmd.distanceModel === 'exponential'
					) {
						spatial.distanceModel = cmd.distanceModel;
					}
					if (
						typeof cmd.refDistance === 'number' &&
						Number.isFinite(cmd.refDistance)
					) {
						spatial.refDistance = cmd.refDistance;
					}
					if (
						typeof cmd.maxDistance === 'number' &&
						Number.isFinite(cmd.maxDistance)
					) {
						spatial.maxDistance = cmd.maxDistance;
					}
					if (
						typeof cmd.rolloffFactor === 'number' &&
						Number.isFinite(cmd.rolloffFactor)
					) {
						spatial.rolloffFactor = cmd.rolloffFactor;
					}
					if (
						typeof cmd.coneInnerAngle === 'number' &&
						Number.isFinite(cmd.coneInnerAngle)
					) {
						spatial.coneInnerAngle = cmd.coneInnerAngle;
					}
					if (
						typeof cmd.coneOuterAngle === 'number' &&
						Number.isFinite(cmd.coneOuterAngle)
					) {
						spatial.coneOuterAngle = cmd.coneOuterAngle;
					}
					if (
						typeof cmd.coneOuterGain === 'number' &&
						Number.isFinite(cmd.coneOuterGain)
					) {
						spatial.coneOuterGain = cmd.coneOuterGain;
					}
					if (
						typeof cmd.positionX === 'number' &&
						typeof cmd.positionY === 'number' &&
						typeof cmd.positionZ === 'number'
					) {
						if (spatial.positionX && spatial.positionY && spatial.positionZ) {
							spatial.positionX.value = cmd.positionX;
							spatial.positionY.value = cmd.positionY;
							spatial.positionZ.value = cmd.positionZ;
						} else if (typeof spatial.setPosition === 'function') {
							spatial.setPosition(cmd.positionX, cmd.positionY, cmd.positionZ);
						}
					}
					if (
						typeof cmd.orientationX === 'number' &&
						typeof cmd.orientationY === 'number' &&
						typeof cmd.orientationZ === 'number'
					) {
						if (
							spatial.orientationX &&
							spatial.orientationY &&
							spatial.orientationZ
						) {
							spatial.orientationX.value = cmd.orientationX;
							spatial.orientationY.value = cmd.orientationY;
							spatial.orientationZ.value = cmd.orientationZ;
						} else if (typeof spatial.setOrientation === 'function') {
							spatial.setOrientation(
								cmd.orientationX,
								cmd.orientationY,
								cmd.orientationZ,
							);
						}
					}
				}
				return;
			}
		}
	}

	private replaceTransferredCanvas(
		nodeId: number,
		prevCanvas: HostDOMElementLike,
	): HostDOMElementLike {
		const fresh = this.hostDoc.createElement('canvas');
		const prevAttrs = (
			prevCanvas as {
				attributes?: ArrayLike<{
					name: string;
					value: string;
					namespaceURI?: string | null;
				}>;
			}
		).attributes;
		if (prevAttrs && prevAttrs.length > 0) {
			for (let i = 0; i < prevAttrs.length; i++) {
				const attr = prevAttrs[i];
				if (!attr || !attr.name) continue;
				try {
					if (attr.namespaceURI && typeof fresh.setAttributeNS === 'function') {
						fresh.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
					} else {
						fresh.setAttribute(attr.name, attr.value);
					}
				} catch {
					// Ignore invalid or read-only attribute names on replacement canvas.
				}
			}
		} else {
			const idAttr = prevCanvas.getAttribute('id');
			if (idAttr !== null) fresh.setAttribute('id', idAttr);
			if (prevCanvas.className) {
				setElementClassName(fresh, prevCanvas.className);
			} else {
				const clsAttr = prevCanvas.getAttribute('class');
				if (clsAttr !== null) fresh.setAttribute('class', clsAttr);
			}
			const styleAttr = prevCanvas.getAttribute('style');
			if (styleAttr !== null) fresh.setAttribute('style', styleAttr);
		}
		const prevStyle = prevCanvas.style as HostDOMStyleLike & {
			cssText?: string;
		};
		const freshStyle = fresh.style as HostDOMStyleLike & { cssText?: string };
		if (typeof prevStyle.cssText === 'string' && prevStyle.cssText) {
			try {
				freshStyle.cssText = prevStyle.cssText;
			} catch {
				// Ignore read-only cssText on mock styles.
			}
		}
		if (this.writeNodeIdAttr) {
			fresh.setAttribute(this.nodeIdAttr, String(nodeId));
		}
		if (prevCanvas.parentNode) {
			prevCanvas.parentNode.insertBefore(fresh, prevCanvas);
			prevCanvas.parentNode.removeChild(prevCanvas);
		}
		this.nodeIds.delete(prevCanvas);
		this.setNode(nodeId, fresh, true);
		this.transferredCanvases.delete(nodeId);
		return fresh;
	}

	applyCanvasBitmap(nodeId: number, bitmap: ImageBitmap): void {
		const closeBitmap = (): void => {
			try {
				bitmap?.close?.();
			} catch {
				// Ignore close errors on already-closed ImageBitmap.
			}
		};
		if (this.disposed || !Number.isFinite(nodeId) || nodeId <= 0 || !bitmap) {
			closeBitmap();
			return;
		}
		const w = Math.trunc(bitmap.width);
		const h = Math.trunc(bitmap.height);
		if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
			closeBitmap();
			return;
		}
		let node = this.getNode(nodeId);
		if (!node && this.pending.length > 0) {
			this.flush();
			node = this.getNode(nodeId);
		}
		if (!node || node.nodeType !== 1) {
			closeBitmap();
			return;
		}
		if (this.transferredCanvases.has(nodeId)) {
			node = this.replaceTransferredCanvas(nodeId, node as HostDOMElementLike);
		}
		let canvas = node as unknown as {
			width?: number;
			height?: number;
			getContext?: (id: string) => unknown;
		};
		if (typeof canvas.getContext !== 'function') {
			closeBitmap();
			return;
		}

		const tryPresent = (
			target: typeof canvas,
		): 'presented' | 'transferred' | 'unsupported' => {
			if (target.width !== w) target.width = w;
			if (target.height !== h) target.height = h;
			let brCtx: unknown;
			try {
				brCtx = target.getContext?.('bitmaprenderer') ?? null;
			} catch {
				return 'transferred';
			}
			const brTyped = brCtx as {
				transferFromImageBitmap?: (bmp: ImageBitmap) => void;
			} | null;
			if (brTyped && typeof brTyped.transferFromImageBitmap === 'function') {
				brTyped.transferFromImageBitmap(bitmap);
				return 'presented';
			}
			let ctx2d: unknown;
			try {
				ctx2d = target.getContext?.('2d') ?? null;
			} catch {
				return 'transferred';
			}
			const ctx2dTyped = ctx2d as {
				drawImage?: (img: ImageBitmap, dx: number, dy: number) => void;
			} | null;
			if (ctx2dTyped && typeof ctx2dTyped.drawImage === 'function') {
				ctx2dTyped.drawImage(bitmap, 0, 0);
				closeBitmap();
				return 'presented';
			}
			return 'unsupported';
		};

		const status = tryPresent(canvas);
		if (status === 'transferred') {
			node = this.replaceTransferredCanvas(nodeId, node as HostDOMElementLike);
			canvas = node as unknown as typeof canvas;
			if (typeof canvas.getContext !== 'function') {
				closeBitmap();
				return;
			}
			if (tryPresent(canvas) !== 'presented') {
				closeBitmap();
			}
		} else if (status === 'unsupported') {
			closeBitmap();
		}
	}

	applyCanvasFrame(
		nodeId: number,
		width: number,
		height: number,
		pixels: Uint8Array,
	): void {
		if (this.disposed) return;
		if (!Number.isFinite(nodeId) || nodeId <= 0) return;
		if (this.transferredCanvases.has(nodeId)) return;
		const w = Math.trunc(width);
		const h = Math.trunc(height);
		if (
			!Number.isFinite(w) ||
			!Number.isFinite(h) ||
			w <= 0 ||
			h <= 0 ||
			!pixels
		) {
			return;
		}
		const expectedBytes = w * h * 4;
		if (pixels.byteLength < expectedBytes) return;

		let node = this.getNode(nodeId);
		if (!node && this.pending.length > 0) {
			this.flush();
			node = this.getNode(nodeId);
		}
		if (!node || node.nodeType !== 1) return;

		const canvas = node as unknown as {
			width?: number;
			height?: number;
			getContext?: (id: string) => {
				createImageData?: (w: number, h: number) => ImageData;
				putImageData?: (img: ImageData, dx: number, dy: number) => void;
			} | null;
		};
		if (typeof canvas.getContext !== 'function') return;
		if (canvas.width !== w) canvas.width = w;
		if (canvas.height !== h) canvas.height = h;
		const ctx = canvas.getContext('2d');
		if (!ctx || typeof ctx.putImageData !== 'function') return;

		const src = pixels.subarray(0, expectedBytes);
		let imgData: ImageData | null = null;
		if (typeof ctx.createImageData === 'function') {
			imgData = ctx.createImageData(w, h);
			imgData.data.set(src);
		} else if (typeof ImageData === 'function') {
			const copy = new Uint8ClampedArray(expectedBytes);
			copy.set(src);
			imgData = new ImageData(copy, w, h);
		}
		if (imgData) {
			ctx.putImageData(imgData, 0, 0);
		}
	}

	private releaseHostLocks(): void {
		const hostDocRef = this.hostDoc as unknown as {
			pointerLockElement?: HostDOMNodeLike | null;
			fullscreenElement?: HostDOMNodeLike | null;
			exitPointerLock?: () => unknown;
			exitFullscreen?: () => unknown;
		};
		if (
			this.getActivePointerLockNodeId() !== null &&
			typeof hostDocRef.exitPointerLock === 'function'
		) {
			try {
				hostDocRef.exitPointerLock();
			} catch {
				// Ignore if pointer lock is no longer active.
			}
		}
		const shadowDocOrRoot = this.shadowRoot as unknown as {
			fullscreenElement?: HostDOMNodeLike | null;
		};
		const fsEl =
			shadowDocOrRoot.fullscreenElement ?? hostDocRef.fullscreenElement ?? null;
		const ownsFullscreen =
			fsEl !== null &&
			(this.nodeIds.has(fsEl) ||
				fsEl === (this.hostEl as unknown) ||
				fsEl === this.rootEl);
		if (ownsFullscreen && typeof hostDocRef.exitFullscreen === 'function') {
			try {
				const res = hostDocRef.exitFullscreen();
				if (res && typeof (res as Promise<unknown>).catch === 'function') {
					void (res as Promise<unknown>).catch(() => {});
				}
			} catch {
				// Ignore if fullscreen is no longer active.
			}
		}
	}

	private releaseAllCapturedPointers(): void {
		for (const [pointerId, nodeId] of this.activeCapturedPointers) {
			const el = this.nodes.get(nodeId) as
				| (HostDOMElementLike & {
						releasePointerCapture?: (id: number) => void;
				  })
				| undefined;
			if (el && typeof el.releasePointerCapture === 'function') {
				try {
					el.releasePointerCapture(pointerId);
				} catch {
					// Ignore NotFoundError/InvalidPointerId during reset/dispose.
				}
			}
		}
		this.activeCapturedPointers.clear();
	}

	private disposePaintSurface(): void {
		if (this.paintDecoder) {
			try {
				if (this.paintDecoder.state !== 'closed') {
					this.paintDecoder.close();
				}
			} catch {
				// Ignore decoder close errors during teardown.
			}
			this.paintDecoder = null;
		}
		this.paintDecoderCodec = '';
		this.paintDecoderWidth = 0;
		this.paintDecoderHeight = 0;
		this.paintNeedKey = true;
		if (this.paintCanvas && this.paintCanvas.parentNode) {
			this.paintCanvas.parentNode.removeChild(this.paintCanvas);
		}
		this.paintCanvas = null;
		this.paintCtx = null;
	}

	private ensurePaintCanvas(
		width: number,
		height: number,
	): CanvasRenderingContext2D | null {
		if (!this.paintCanvas) {
			const canvas = this.hostDoc.createElement('canvas');
			canvas.setAttribute('data-stomp-paint-overlay', '1');
			canvas.style.setProperty('position', 'absolute');
			canvas.style.setProperty('inset', '0');
			canvas.style.setProperty('width', '100%');
			canvas.style.setProperty('height', '100%');
			canvas.style.setProperty('pointer-events', 'none');
			canvas.style.setProperty('z-index', '2147483646');
			this.shadowRoot.appendChild(canvas);
			this.paintCanvas = canvas;
			const htmlCanvas = canvas as unknown as {
				getContext?: (id: string) => CanvasRenderingContext2D | null;
			};
			this.paintCtx =
				typeof htmlCanvas.getContext === 'function'
					? htmlCanvas.getContext('2d')
					: null;
		}
		const htmlCanvas = this.paintCanvas as unknown as {
			width?: number;
			height?: number;
		};
		if (htmlCanvas.width !== width) htmlCanvas.width = width;
		if (htmlCanvas.height !== height) htmlCanvas.height = height;
		return this.paintCtx;
	}

	private selectPaintH264Codec(
		width: number,
		height: number,
		explicit?: string,
	): string {
		if (explicit && explicit.length === 11) {
			const isHex = (c: number): boolean =>
				(c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
			if (
				explicit.charCodeAt(0) === 97 &&
				explicit.charCodeAt(1) === 118 &&
				explicit.charCodeAt(2) === 99 &&
				explicit.charCodeAt(3) === 49 &&
				explicit.charCodeAt(4) === 46 &&
				isHex(explicit.charCodeAt(5)) &&
				isHex(explicit.charCodeAt(6)) &&
				isHex(explicit.charCodeAt(7)) &&
				isHex(explicit.charCodeAt(8)) &&
				isHex(explicit.charCodeAt(9)) &&
				isHex(explicit.charCodeAt(10))
			) {
				return explicit;
			}
		}
		const pixels = width * height;
		if (pixels <= 1280 * 720) return 'avc1.42E020';
		if (pixels <= 1920 * 1080) return 'avc1.42E02A';
		return 'avc1.42E033';
	}

	private ensurePaintVideoDecoder(
		width: number,
		height: number,
		codecString: string,
	): VideoDecoder | null {
		if (
			typeof VideoDecoder !== 'function' ||
			typeof EncodedVideoChunk !== 'function'
		) {
			return null;
		}
		const needsConfig =
			!this.paintDecoder ||
			this.paintDecoder.state === 'closed' ||
			this.paintDecoderCodec !== codecString ||
			this.paintDecoderWidth !== width ||
			this.paintDecoderHeight !== height;

		if (!needsConfig && this.paintDecoder) {
			return this.paintDecoder;
		}

		if (this.paintDecoder) {
			try {
				if (this.paintDecoder.state !== 'closed') {
					this.paintDecoder.reset();
				} else {
					this.paintDecoder = null;
				}
			} catch {
				try {
					this.paintDecoder?.close();
				} catch {
					// Ignore close error on broken decoder.
				}
				this.paintDecoder = null;
			}
		}

		if (!this.paintDecoder) {
			this.paintDecoder = new VideoDecoder({
				output: (videoFrame: VideoFrame) => {
					try {
						if (this.disposed) return;
						const w = videoFrame.displayWidth || this.paintDecoderWidth;
						const h = videoFrame.displayHeight || this.paintDecoderHeight;
						const ctx = this.ensurePaintCanvas(w, h);
						if (ctx) {
							ctx.drawImage(videoFrame, 0, 0);
						}
					} finally {
						videoFrame.close();
					}
				},
				error: () => {
					this.paintNeedKey = true;
				},
			});
		}

		const config: VideoDecoderConfig & {
			avc?: { format: 'annexb' | 'avc' };
		} = {
			codec: codecString,
			codedWidth: width,
			codedHeight: height,
			hardwareAcceleration: 'prefer-hardware',
			optimizeForLatency: true,
			avc: { format: 'annexb' },
		};
		this.paintDecoder.configure(config);
		this.paintDecoderCodec = codecString;
		this.paintDecoderWidth = width;
		this.paintDecoderHeight = height;
		this.paintNeedKey = true;
		return this.paintDecoder;
	}

	applyPaintFrame(frame: {
		codec: string;
		width: number;
		height: number;
		data: Uint8Array;
		frameId?: number;
		timestampUs?: number;
		keyframe?: boolean;
		codecString?: string;
	}): void {
		if (this.disposed) return;
		const w = Math.trunc(frame.width);
		const h = Math.trunc(frame.height);
		if (
			!Number.isFinite(w) ||
			!Number.isFinite(h) ||
			w <= 0 ||
			h <= 0 ||
			!frame.data ||
			frame.data.byteLength === 0
		) {
			return;
		}

		if (frame.codec === 'h264') {
			const codecStr = this.selectPaintH264Codec(w, h, frame.codecString);
			const decoder = this.ensurePaintVideoDecoder(w, h, codecStr);
			if (!decoder) return;
			this.ensurePaintCanvas(w, h);
			const isKey = frame.keyframe === true;
			if (this.paintNeedKey && !isKey) {
				return;
			}
			const fallbackTs = (frame.frameId ?? 0) * 33333;
			const tsUs =
				typeof frame.timestampUs === 'number' &&
				Number.isFinite(frame.timestampUs)
					? Math.max(0, Math.trunc(frame.timestampUs))
					: Number.isFinite(fallbackTs)
						? Math.max(0, Math.trunc(fallbackTs))
						: 0;
			try {
				const chunk = new EncodedVideoChunk({
					type: isKey ? 'key' : 'delta',
					timestamp: tsUs,
					data: frame.data,
				});
				decoder.decode(chunk);
				if (isKey) this.paintNeedKey = false;
			} catch {
				this.paintNeedKey = true;
			}
			return;
		}

		const ctx = this.ensurePaintCanvas(w, h);
		if (!ctx) return;

		if (frame.codec === 'png') {
			if (
				typeof createImageBitmap !== 'function' ||
				typeof Blob === 'undefined'
			) {
				return;
			}
			const copy = new Uint8Array(frame.data.byteLength);
			copy.set(frame.data);
			const blob = new Blob([copy], { type: 'image/png' });
			void createImageBitmap(blob)
				.then((bmp) => {
					try {
						if (!this.disposed && this.paintCtx) {
							this.paintCtx.drawImage(bmp, 0, 0);
						}
					} finally {
						bmp.close();
					}
				})
				.catch(() => {});
			return;
		}

		if (frame.codec === 'raw') {
			const expected = w * h * 4;
			if (frame.data.byteLength < expected) return;
			const src = frame.data.subarray(0, expected);
			let imgData: ImageData | null = null;
			if (typeof ctx.createImageData === 'function') {
				imgData = ctx.createImageData(w, h);
				imgData.data.set(src);
			} else if (typeof ImageData === 'function') {
				const copy = new Uint8ClampedArray(expected);
				copy.set(src);
				imgData = new ImageData(copy, w, h);
			}
			if (imgData) ctx.putImageData(imgData, 0, 0);
		}
	}

	measureNodeLayout(nodeId: number): MeasuredNodeLayout | null {
		if (this.disposed) return null;
		if (
			this.pending.length > 0 ||
			this.pendingAppends.size > 0 ||
			this.sheetsDirty
		) {
			this.flush();
		}
		const node = this.getNode(nodeId);
		if (!node || node.nodeType !== 1) return null;
		if (nodeId > 0) {
			this.addObservedLayoutNodeId(nodeId);
		}

		const el = node as unknown as {
			getBoundingClientRect?: () => {
				x?: number;
				y?: number;
				width?: number;
				height?: number;
				top?: number;
				left?: number;
				right?: number;
				bottom?: number;
			};
			clientWidth?: number;
			clientHeight?: number;
			scrollWidth?: number;
			scrollHeight?: number;
			scrollTop?: number;
			scrollLeft?: number;
			offsetWidth?: number;
			offsetHeight?: number;
			offsetTop?: number;
			offsetLeft?: number;
			offsetParent?: unknown;
		};
		const rect =
			typeof el.getBoundingClientRect === 'function'
				? el.getBoundingClientRect()
				: null;
		const { x: originX, y: originY } =
			node === this.rootEl ? { x: 0, y: 0 } : this.getRootOrigin();
		const rawX = rect?.x ?? rect?.left ?? 0;
		const rawY = rect?.y ?? rect?.top ?? 0;
		const x = rawX - originX;
		const y = rawY - originY;
		const width = rect?.width ?? el.offsetWidth ?? el.clientWidth ?? 0;
		const height = rect?.height ?? el.offsetHeight ?? el.clientHeight ?? 0;
		const top = (rect?.top ?? rawY) - originY;
		const left = (rect?.left ?? rawX) - originX;
		const right = (rect?.right ?? rawX + width) - originX;
		const bottom = (rect?.bottom ?? rawY + height) - originY;
		const isHtmlRoot = this.rootRoles.get(nodeId) === this.htmlClass;
		const rootElMetrics = this.rootEl as unknown as {
			clientWidth?: number;
			clientHeight?: number;
			scrollWidth?: number;
			scrollHeight?: number;
			scrollTop?: number;
			scrollLeft?: number;
		};
		const rootRect =
			isHtmlRoot && typeof this.rootEl.getBoundingClientRect === 'function'
				? this.rootEl.getBoundingClientRect()
				: null;
		const clientWidth = isHtmlRoot
			? rootElMetrics.clientWidth && rootElMetrics.clientWidth > 0
				? rootElMetrics.clientWidth
				: rootRect && rootRect.width > 0
					? rootRect.width
					: (el.clientWidth ?? width)
			: (el.clientWidth ?? width);
		const clientHeight = isHtmlRoot
			? rootElMetrics.clientHeight && rootElMetrics.clientHeight > 0
				? rootElMetrics.clientHeight
				: rootRect && rootRect.height > 0
					? rootRect.height
					: (el.clientHeight ?? height)
			: (el.clientHeight ?? height);
		const scrollWidth = isHtmlRoot
			? Math.max(
					el.scrollWidth ?? 0,
					rootElMetrics.scrollWidth ?? 0,
					clientWidth,
				)
			: (el.scrollWidth ?? el.clientWidth ?? width);
		const scrollHeight = isHtmlRoot
			? Math.max(
					el.scrollHeight ?? 0,
					rootElMetrics.scrollHeight ?? 0,
					clientHeight,
				)
			: (el.scrollHeight ?? el.clientHeight ?? height);
		const scrollTop = isHtmlRoot
			? (rootElMetrics.scrollTop ?? el.scrollTop ?? 0)
			: (el.scrollTop ?? 0);
		const scrollLeft = isHtmlRoot
			? (rootElMetrics.scrollLeft ?? el.scrollLeft ?? 0)
			: (el.scrollLeft ?? 0);
		return {
			x,
			y,
			width,
			height,
			top,
			left,
			right,
			bottom,
			clientWidth,
			clientHeight,
			scrollWidth,
			scrollHeight,
			scrollTop,
			scrollLeft,
			offsetWidth: el.offsetWidth ?? width,
			offsetHeight: el.offsetHeight ?? height,
			offsetTop:
				typeof el.offsetTop === 'number' && Number.isFinite(el.offsetTop)
					? el.offsetTop
					: 0,
			offsetLeft:
				typeof el.offsetLeft === 'number' && Number.isFinite(el.offsetLeft)
					? el.offsetLeft
					: 0,
			offsetParentNodeId: this.resolveOffsetParentNodeId(el, isHtmlRoot),
		};
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.pendingFrameId !== null) {
			this.cancelFrame(this.pendingFrameId);
			this.pendingFrameId = null;
		}
		if (this.pendingMoveFrameId !== null) {
			this.cancelFrame(this.pendingMoveFrameId);
			this.pendingMoveFrameId = null;
		}
		if (this.pendingRescopeFrameId !== null) {
			this.cancelFrame(this.pendingRescopeFrameId);
			this.pendingRescopeFrameId = null;
		}
		if (this.layoutSyncThrottleFrameId !== null) {
			this.cancelFrame(this.layoutSyncThrottleFrameId);
			this.layoutSyncThrottleFrameId = null;
		}
		this.layoutSyncRanThisFrame = false;
		this.layoutSyncDeferred = false;
		this.observedLayoutCursor = 0;
		this.hostFontStylesDirty = false;
		this.hostPropertyStylesDirty = false;
		this.pendingSheetRescopes.clear();
		this.pendingShadowSheetRescopes.clear();
		if (this.rescopeDebounceTimer !== null) {
			clearTimeout(this.rescopeDebounceTimer);
			this.rescopeDebounceTimer = null;
		}
		this.clearImageRetryTimers();
		this.disconnectLazyImgObserver();
		this.resetCosmeticClassIdState();
		if (this.cosmeticProceduralTimer !== null) {
			clearTimeout(this.cosmeticProceduralTimer);
			this.cosmeticProceduralTimer = null;
		}
		this.pendingMoveEvents.clear();
		for (const cancel of this.microtaskCancels.values()) {
			try {
				cancel();
			} catch {
				// Ignore cancel errors during reset/dispose.
			}
		}
		this.microtaskCancels.clear();
		this.pending.length = 0;
		this.pendingNeedsCoalesce = false;
		this.pendingAppends.clear();
		this.pendingChildParent.clear();
		this.pendingRemovedNodes.clear();
		this.dirtyLayoutNodeIds.clear();
		this.clearObservedLayoutNodeIds();
		this.removedLayoutNodeIds.clear();
		this.lastLayoutMetrics.clear();
		this.appendListPool.length = 0;

		for (const overlay of this.hostOverlays.values()) {
			try {
				overlay.dispose();
			} catch {
				// Ignore overlay dispose errors during dispose.
			}
		}
		this.hostOverlays.clear();
		this.collapsedNodeIds.clear();
		this.hostOverlayLayer = null;
		this.disposePaintSurface();

		for (const child of this.childViewports.values()) {
			try {
				child.dispose();
			} catch {
				// Ignore child viewport dispose errors during dispose.
			}
		}
		this.childViewports.clear();
		this.childContainers.clear();
		this.inertNodeIds.clear();
		this.svgNodeIds.clear();
		this.svgHrefMirrorNodeIds.clear();
		this.nodeTagNames.clear();
		this.mediaNodeIds.clear();
		this.canvasNodeIds.clear();
		this.cachedMoveOrigin = null;
		this.rootRoles.clear();
		this.rootOverflowDirty = false;
		this.rootBackgroundDirty = false;
		this.overflowPropagatedNodeId = null;
		this.bgPropagatedNodeId = null;
		this.lastRootBgColor = '';
		this.lastRootBgImage = '';
		this.lastRootBgPosition = '';
		this.lastRootBgSize = '';
		this.lastRootBgRepeat = '';
		this.lastRootBgAttachment = '';
		this.rootOverflowX = this.defaultRootOverflow;
		this.rootOverflowY = this.defaultRootOverflow;
		this.rootEl.style.removeProperty('overflow-x');
		this.rootEl.style.removeProperty('overflow-y');
		this.rootEl.style.removeProperty('background-color');
		this.rootEl.style.removeProperty('background-image');
		this.rootEl.style.removeProperty('background-position');
		this.rootEl.style.removeProperty('background-size');
		this.rootEl.style.removeProperty('background-repeat');
		this.rootEl.style.removeProperty('background-attachment');
		this.rootEl.style.setProperty('overflow', this.defaultRootOverflow);
		try {
			if (typeof this.rootEl.scrollTop === 'number') {
				this.rootEl.scrollTop = 0;
			}
			if (typeof this.rootEl.scrollLeft === 'number') {
				this.rootEl.scrollLeft = 0;
			}
		} catch {
			// Ignore read-only scrollTop/scrollLeft on minimal host shims.
		}
		this.recentOverOutInTurn.clear();
		this.transferredCanvases.clear();

		for (const unbind of this.boundMediaNodes.values()) {
			try {
				unbind();
			} catch {
				// Ignore media unbind errors during teardown.
			}
		}
		this.boundMediaNodes.clear();
		for (const unbind of this.imageLoadCleanups.values()) {
			try {
				unbind();
			} catch {
				// Ignore image cleanup errors during teardown.
			}
		}
		this.imageLoadCleanups.clear();
		for (const cleanups of this.innerShadowCleanups.values()) {
			for (const unbind of cleanups) {
				try {
					unbind();
				} catch {
					// Ignore shadow cleanup errors during teardown.
				}
			}
		}
		this.innerShadowCleanups.clear();
		this.priorityLayoutNodeIds.clear();
		this.pendingShadowSheetRescopes.clear();
		if (this.rescopeDebounceTimer !== null) {
			clearTimeout(this.rescopeDebounceTimer);
			this.rescopeDebounceTimer = null;
		}

		for (const entry of this.sourceBuffers.values()) {
			entry.queue.length = 0;
			entry.queueHead = 0;
			for (const unbind of entry.cleanup) {
				try {
					unbind();
				} catch {
					// Ignore SourceBuffer cleanup errors during teardown.
				}
			}
		}
		this.sourceBuffers.clear();

		for (const cleanups of this.mediaSourceCleanups.values()) {
			for (const unbind of cleanups) {
				try {
					unbind();
				} catch {
					// Ignore MediaSource cleanup errors during teardown.
				}
			}
		}
		this.mediaSourceCleanups.clear();

		for (const blobUrl of this.mediaSourceBlobUrls.values()) {
			this.revokeBlobUrlSafe(blobUrl);
		}
		this.mediaSourceBlobUrls.clear();
		this.mediaSources.clear();
		this.pendingMsOpenOps.clear();
		this.pendingSbIds.clear();
		this.pendingSbCommands.clear();
		this.nodeAttachedMs.clear();
		this.detachedMediaNodes.clear();
		this.pendingMediaCommands.clear();
		this.pendingMsAttachCommands.clear();
		this.pendingPlayMediaNodeIds.clear();
		this.autoplayMutedMediaNodeIds.clear();
		this.deferredUnmuteMediaNodeIds.clear();
		this.recentUserValues.clear();
		this.cleanupAudioContexts();

		for (const { type, fn, capture, target } of this.boundListeners) {
			try {
				if (target === 'doc') {
					this.hostDoc.removeEventListener?.(type, fn, capture);
				} else {
					this.shadowRoot.removeEventListener(type, fn, capture);
				}
			} catch {
				// Ignore listener removal errors during dispose.
			}
		}
		this.boundListeners.length = 0;

		if (
			'adoptedStyleSheets' in this.shadowRoot &&
			Array.isArray(this.shadowRoot.adoptedStyleSheets)
		) {
			this.shadowRoot.adoptedStyleSheets = [];
		}

		while (this.shadowRoot.firstChild) {
			this.shadowRoot.removeChild(this.shadowRoot.firstChild);
		}

		this.releaseHostLocks();
		this.releaseAllCapturedPointers();
		this.nodes.clear();
		this.shadowRootNodeIds.clear();
		for (const sr of this.nativeShadowRoots.values()) {
			if ('adoptedStyleSheets' in sr && Array.isArray(sr.adoptedStyleSheets)) {
				sr.adoptedStyleSheets = [];
			}
		}
		this.nativeShadowRoots.clear();
		this.hostNodeShadowRootId.clear();
		this.shadowRootSheets.clear();
		this.shadowRootStyleEls.clear();
		this.sheetShadowRootIds.clear();
		this.nodeArray.length = 0;
		this.sheets.clear();
		this.rawSheets.clear();
		this.sheetBaseUrls.clear();
		this.mediaDependentSheetIds.clear();
		this.mediaDependentShadowSheets.clear();
		this.shadowSheetScopeCache.clear();
		this.sourceMediaAttrs.clear();
		this.skippedSourceSrcsets.clear();
		this.pendingSourceSrcsets.clear();
		this.sheetFontFaces.clear();
		this.sheetProperties.clear();
		this.viewportActive = false;
		this.lastInteractedNodeId = null;
		this.lastFocusedNodeId = null;
		this.pendingFocusNodeId = null;
		this.lastRequestedPointerLockNodeId = null;
		this.pendingPointerLockRequest = null;
		this.activeMouseDrag = false;
		this.activeMouseButtonDown = false;
		this.activeDragNodeId = null;
		this.activeCapturedPointers.clear();
		this.activeTouchDragNodeId = null;
		this.observedNativePointerRawUpdate = false;
		this.removeHostFontStyleEl();
		this.removeHostPropertyStyleEl();
		this.sharedKeyframes.clear();
		this.sharedFonts.clear();
		this.clearAssetBlobCache();
		this.revokedBlobUrls.clear();
		this.constructedSheets.clear();
		this.dirtySheetIds.clear();
		this.lastAdoptedSheets = null;
		this.lastHostFontCss = '';
		this.lastHostPropertyCss = '';
		this.sheetsDirty = false;
		if (this.renderGateTimer !== null) {
			clearTimeout(this.renderGateTimer);
			this.renderGateTimer = null;
		}
		this.renderBlocked = false;
		this.pendingFocusNodeId = null;
		this.lastRequestedPointerLockNodeId = null;
		this.pendingPointerLockRequest = null;
		this.observedNativePointerRawUpdate = false;
		if (this.resizeObserver) {
			try {
				this.resizeObserver.disconnect();
			} catch {
				// Ignore disconnect errors.
			}
			this.resizeObserver = null;
		}
		if (this.windowResizeCleanup) {
			this.windowResizeCleanup();
			this.windowResizeCleanup = null;
		}
		this.mediaDependentSheetIds.clear();
		this.mediaDependentShadowSheets.clear();
		this.shadowSheetScopeCache.clear();
		this.sourceMediaAttrs.clear();
		this.skippedSourceSrcsets.clear();
		this.pendingSourceSrcsets.clear();
		this.fallbackStyleNodes.clear();
	}
}

/**
 * Registers the `<stomp-viewport>` custom element on demand. Never invoked on
 * module import so implementors pay zero global side effects.
 */
export function registerStompViewportElement(
	tagName = 'stomp-viewport',
): boolean {
	if (
		typeof customElements === 'undefined' ||
		typeof HTMLElement === 'undefined'
	) {
		return false;
	}
	if (customElements.get(tagName)) return true;

	class StompViewportElement extends HTMLElement {
		private host: ViewportHost | null = null;

		mount(options: ViewportHostOptions): ViewportHost {
			if (this.host && !this.host.isDisposed) {
				return this.host;
			}
			this.host = new ViewportHost(this as unknown as HostElementLike, options);
			return this.host;
		}

		disconnectedCallback(): void {
			this.host?.dispose();
			this.host = null;
		}
	}

	customElements.define(tagName, StompViewportElement);
	return true;
}
