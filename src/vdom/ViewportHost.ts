// No-iframe <stomp-viewport> host controller: mounts into a closed ShadowRoot,
// applies adoptedStyleSheets + CSS containment + root style reset, flushes
// batched MutationRing commands on requestAnimationFrame, forwards user events
// back to the virtual document, and disposes cleanly with zero side effects on
// module import.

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
	makeSafeCssPrefix,
	namespaceCustomPropertiesInValue,
	namespaceCustomPropertyName,
	parseDeclarations,
	rewriteCssUrls,
	scopeCSS,
	scopeViewportUnitsInValue,
} from './ScopedCSS';
import {
	VirtualCustomEvent,
	VirtualDocument,
	VirtualEvent,
	type DocumentMutationEvent,
} from './VirtualDOM';

export interface ForwardedViewportEvent {
	type: string;
	nodeId: number;
	bubbles: boolean;
	cancelable: boolean;
	value?: string;
	checked?: boolean;
	key?: string;
	clientX?: number;
	clientY?: number;
	movementX?: number;
	movementY?: number;
	pointerLockNodeId?: number | null;
	fullscreenNodeId?: number | null;
}

export interface LayoutSyncEntry {
	nodeId: number;
	x: number;
	y: number;
	width: number;
	height: number;
	scrollTop?: number;
	scrollLeft?: number;
}

export interface HostDOMStyleLike {
	setProperty(name: string, value: string, priority?: string): void;
	removeProperty(name: string): void;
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
	removeAttribute(name: string): void;
	getAttribute(name: string): string | null;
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
}

export interface HostDocumentLike {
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

export interface ViewportHostOptions {
	instanceId: string;
	baseUrl?: string;
	resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	hostDocument?: HostDocumentLike;
	virtualDocument?: VirtualDocument;
	geometryCache?: LayoutGeometryCache;
	onLayoutSync?: (entries: LayoutSyncEntry[]) => void;
	onEvent?: (event: ForwardedViewportEvent) => void;
	onMediaEvent?: (event: Record<string, unknown>) => void;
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
	/** Custom class for remapped `<html>` (default `'stomp-html'`). */
	htmlClass?: string;
	/** Custom class for remapped `<body>` (default `'stomp-body'`). */
	bodyClass?: string;
	/** Namespace `--foo` custom properties per viewport (default `true`). */
	namespaceCustomProps?: boolean;
	/** Remap CSS viewport units to container query units (default `true`). */
	scopeViewportUnits?: boolean;
	scheduleFrame?: (cb: () => void) => number;
	cancelFrame?: (id: number) => void;
}

const STOP_PROPAGATION_EVENTS = new Set([
	'click',
	'dblclick',
	'mousedown',
	'mouseup',
	'pointerdown',
	'pointerup',
	'keydown',
	'keyup',
	'keypress',
	'input',
	'change',
	'submit',
	'focusin',
	'focusout',
]);

const HOST_INTERACT_EVENTS = new Set([
	'pointerdown',
	'mousedown',
	'click',
	'focusin',
]);

const DEFAULT_FORWARDED_EVENTS = [
	'click',
	'dblclick',
	'mousedown',
	'mouseup',
	'mousemove',
	'wheel',
	'contextmenu',
	'pointerdown',
	'pointerup',
	'pointermove',
	'keydown',
	'keyup',
	'keypress',
	'input',
	'change',
	'submit',
	'focusin',
	'focusout',
	'focus',
	'blur',
];

const NODE_ID_ATTR = 'data-stomp-nid';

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
	'lineargradient',
	'radialgradient',
	'stop',
	'text',
	'tspan',
	'clippath',
	'mask',
]);

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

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
	'lineargradient',
	'radialgradient',
	'stop',
	'text',
	'tspan',
	'clippath',
	'mask',
]);

const SVG_CANONICAL_TAGS = new Map<string, string>([
	['lineargradient', 'linearGradient'],
	['radialgradient', 'radialGradient'],
	['clippath', 'clipPath'],
]);

const SVG_CANONICAL_ATTRS = new Map<string, string>([
	['viewbox', 'viewBox'],
	['preserveaspectratio', 'preserveAspectRatio'],
	['gradientunits', 'gradientUnits'],
	['gradienttransform', 'gradientTransform'],
	['clippathunits', 'clipPathUnits'],
	['patternunits', 'patternUnits'],
	['patterntransform', 'patternTransform'],
	['spreadmethod', 'spreadMethod'],
]);

const INERT_TAGS = new Set([
	'script',
	'iframe',
	'object',
	'embed',
	'style',
	'link',
	'base',
	'meta',
	'noscript',
	'frame',
	'frameset',
	'applet',
	'portal',
	'foreignobject',
	'animate',
	'set',
	'use',
]);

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
]);

const SINGLE_URL_ATTRS = new Set([
	'href',
	'xlink:href',
	'src',
	'action',
	'formaction',
	'poster',
	'data',
	'background',
	'cite',
	'manifest',
]);

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i;
const IMPORTANT_SUFFIX_RE = /\s*!\s*important\s*$/i;

function stripAsciiControlAndSpace(input: string): string {
	let firstBad = -1;
	for (let i = 0; i < input.length; i++) {
		if (input.charCodeAt(i) <= 0x20) {
			firstBad = i;
			break;
		}
	}
	if (firstBad === -1) return input;
	let out = input.slice(0, firstBad);
	for (let i = firstBad + 1; i < input.length; i++) {
		if (input.charCodeAt(i) > 0x20) out += input[i];
	}
	return out;
}

function isSafeUrlAttrValue(raw: string): boolean {
	const compact = stripAsciiControlAndSpace(raw);
	if (!compact || compact.charCodeAt(0) === 35) return true;
	if (compact.startsWith('https:') || compact.startsWith('http:')) {
		return true;
	}
	const lower = compact.toLowerCase();
	if (
		lower.startsWith('http:') ||
		lower.startsWith('https:') ||
		lower.startsWith('mailto:') ||
		lower.startsWith('tel:')
	) {
		return true;
	}
	if (lower.startsWith('blob:')) {
		const rest = lower.slice(5);
		return (
			rest.startsWith('https://') ||
			rest.startsWith('http://') ||
			rest.startsWith('null/')
		);
	}
	if (lower.startsWith('data:')) {
		return SAFE_DATA_IMAGE_RE.test(lower);
	}
	// Relative URL: no colon before the first '/', '?', or '#'.
	const colonIdx = lower.indexOf(':');
	if (colonIdx === -1) return true;
	const slashIdx = lower.indexOf('/');
	const queryIdx = lower.indexOf('?');
	const hashIdx = lower.indexOf('#');
	let firstDelim = lower.length;
	if (slashIdx !== -1 && slashIdx < firstDelim) firstDelim = slashIdx;
	if (queryIdx !== -1 && queryIdx < firstDelim) firstDelim = queryIdx;
	if (hashIdx !== -1 && hashIdx < firstDelim) firstDelim = hashIdx;
	return colonIdx > firstDelim;
}

function isSafeSrcsetAttrValue(raw: string): boolean {
	// Parse comma-separated image candidates while respecting commas inside data: URLs.
	const len = raw.length;
	let i = 0;
	while (i < len) {
		while (i < len && (raw.charCodeAt(i) === 44 || raw.charCodeAt(i) <= 0x20)) {
			i++;
		}
		if (i >= len) break;
		const urlStart = i;
		while (i < len && raw.charCodeAt(i) > 0x20) {
			if (raw.charCodeAt(i) === 44) {
				const soFar = stripAsciiControlAndSpace(
					raw.slice(urlStart, i),
				).toLowerCase();
				// If this is a data: URL prefix (e.g. data:image/png;base64,), the comma is part of the URL.
				if (soFar.startsWith('data:') && !soFar.includes(',')) {
					i++;
					continue;
				}
				break;
			}
			i++;
		}
		const urlToken = raw.slice(urlStart, i);
		if (!isSafeUrlAttrValue(urlToken)) return false;
		// Skip optional descriptor until next comma.
		while (i < len && raw.charCodeAt(i) !== 44) i++;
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
		}
	};
	doc.setMutationSink(sink);
	return () => doc.setMutationSink(null);
}

export class ViewportHost {
	readonly instanceId: string;
	readonly baseUrl?: string;

	private readonly hostEl: HostElementLike;
	private readonly shadowRoot: HostShadowRootLike;
	private readonly hostDoc: HostDocumentLike;
	private readonly rootEl: HostDOMElementLike;
	private readonly nodes = new Map<number, HostDOMNodeLike>();
	private readonly nodeArray: Array<HostDOMNodeLike | undefined> = [];
	private readonly nodeIds = new WeakMap<HostDOMNodeLike, number>();
	private readonly pendingAppends = new Map<number, number[]>();
	private readonly pendingChildParent = new Map<number, number>();
	private readonly appendListPool: number[][] = [];
	private readonly sheets = new Map<number, string>();
	private readonly constructedSheets = new Map<number, CSSStyleSheet>();
	private readonly dirtySheetIds = new Set<number>();
	private readonly fallbackStyleNodes = new Map<number, HostDOMElementLike>();
	private readonly boundListeners: Array<{
		type: string;
		fn: (ev: any) => void;
		capture: boolean;
		target?: 'shadow' | 'doc';
	}> = [];
	private pending: MutationCommand[] = [];
	private readonly scheduleFrame: (cb: () => void) => number;
	private readonly cancelFrame: (id: number) => void;
	private readonly resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	private readonly virtualDocument?: VirtualDocument;
	private readonly geometryCache?: LayoutGeometryCache;
	private readonly onLayoutSync?: (entries: LayoutSyncEntry[]) => void;
	private readonly onEvent?: (event: ForwardedViewportEvent) => void;
	private readonly onMediaEvent?: (event: Record<string, unknown>) => void;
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
	private readonly inertNodeIds = new Set<number>();
	private readonly svgNodeIds = new Set<number>();
	private readonly mediaNodeIds = new Set<number>();
	private readonly transferredCanvases = new Set<number>();
	private readonly boundMediaNodes = new Map<number, () => void>();
	private readonly mediaSources = new Map<number, MediaSource>();
	private readonly mediaSourceCleanups = new Map<number, Array<() => void>>();
	private readonly mediaSourceBlobUrls = new Map<number, string>();
	private readonly sourceBuffers = new Map<
		number,
		{
			sb: SourceBuffer;
			queue: Array<() => void>;
			msId: number;
			sbId: number;
			cleanup: Array<() => void>;
		}
	>();
	private readonly childViewports = new Map<number, ViewportHost>();
	private readonly childContainers = new Map<number, HostDOMElementLike>();
	private readonly hostOverlays = new Map<string, HostOverlayHandle>();
	private hostOverlayLayer: HostDOMElementLike | null = null;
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
	};
	private readonly onScheduledFrame = (): void => {
		this.pendingFrameId = null;
		this.flush();
	};

	private pendingFrameId: number | null = null;
	private sheetsDirty = false;
	private disposed = false;

	constructor(hostElement: HostElementLike, options: ViewportHostOptions) {
		this.hostEl = hostElement;
		this.instanceId = options.instanceId;
		this.baseUrl = options.baseUrl;
		this.resolveUrl = options.resolveUrl;
		this.virtualDocument = options.virtualDocument;
		this.geometryCache = options.geometryCache;
		this.onLayoutSync = options.onLayoutSync;
		this.onEvent = options.onEvent;
		this.onMediaEvent = options.onMediaEvent;
		this.onCanvasTransfer = options.onCanvasTransfer;
		this.onHostInteract = options.onHostInteract;
		this.writeNodeIdAttr =
			options.nodeIdAttr !== undefined && options.nodeIdAttr.length > 0;
		this.nodeIdAttr = this.writeNodeIdAttr ? options.nodeIdAttr! : NODE_ID_ATTR;
		this.nodeIdAttrLower = this.nodeIdAttr.toLowerCase();
		this.rootClass = options.rootClass ?? 'stomp-root';
		this.htmlClass = options.htmlClass ?? 'stomp-html';
		this.bodyClass = options.bodyClass ?? 'stomp-body';
		this.namespaceCustomProps = options.namespaceCustomProps !== false;
		this.scopeViewportUnits = options.scopeViewportUnits !== false;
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

		// Mount isolated inner container with root CSS reset, explicit 100%
		// viewport sizing (preventing 0px collapse under container-type: size),
		// scrolling, and containment.
		this.rootEl = this.hostDoc.createElement('div');
		setElementClassName(this.rootEl, this.rootClass);
		this.rootEl.style.setProperty('all', 'initial');
		this.rootEl.style.setProperty('display', 'block');
		this.rootEl.style.setProperty('width', '100%');
		this.rootEl.style.setProperty('height', '100%');
		this.rootEl.style.setProperty('box-sizing', 'border-box');
		this.rootEl.style.setProperty('overflow', 'auto');
		this.rootEl.style.setProperty('contain', 'layout style paint');
		this.rootEl.style.setProperty('isolation', 'isolate');
		this.rootEl.style.setProperty('container-type', 'size');
		this.shadowRoot.appendChild(this.rootEl);

		// Map virtual document root (nodeId 0) to rootEl.
		this.setNode(0, this.rootEl, false);

		// Apply host reset stylesheet via adoptedStyleSheets when supported.
		this.sheets.set(
			0,
			buildHostResetCSS({
				rootClass: this.rootClass,
				htmlClass: this.htmlClass,
				bodyClass: this.bodyClass,
			}),
		);
		this.dirtySheetIds.add(0);
		this.syncStyleSheets();

		// Forward user events from the closed shadow root back to the virtual document.
		// Composed UI events listen in bubble phase so targets and nested child
		// ShadowRoots handle them first, then stopPropagation() blocks leakage to host.
		const eventTypes = options.forwardedEvents ?? DEFAULT_FORWARDED_EVENTS;
		const attached = new Set<string>();
		for (const type of eventTypes) {
			const capture = !STOP_PROPAGATION_EVENTS.has(type);
			const fn = (ev: any): void => this.handleShadowEvent(type, ev);
			this.shadowRoot.addEventListener(type, fn, capture);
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
				if (HOST_INTERACT_EVENTS.has(type)) {
					this.notifyHostInteract(type);
				}
			};
			this.shadowRoot.addEventListener(type, fn, false);
			this.boundListeners.push({ type, fn, capture: false });
		}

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
				const lockedId = lockEl ? (this.nodeIds.get(lockEl) ?? null) : null;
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
			const docListeners: Array<[string, (ev: any) => void]> = [
				['pointerlockchange', handlePointerLockChange],
				['pointerlockerror', handlePointerLockError],
				['fullscreenchange', handleFullscreenChange],
			];
			for (const [type, fn] of docListeners) {
				this.hostDoc.addEventListener(type, fn, false);
				this.boundListeners.push({ type, fn, capture: false, target: 'doc' });
			}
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
		return Array.from(this.sheets.values());
	}

	enqueue(commands: readonly MutationCommand[]): void {
		if (this.disposed || commands.length === 0) return;
		for (let i = 0; i < commands.length; i++) {
			this.pending.push(commands[i]);
		}
		this.scheduleFlush();
	}

	enqueueFromRing(ring: MutationRing): void {
		if (this.disposed) return;
		const batch = ring.drain();
		if (batch.length > 0) this.enqueue(batch);
	}

	enqueueTransferable(buffer: ArrayBuffer): void {
		if (this.disposed) return;
		const batch = decodeMutationBatch(buffer);
		if (batch.length > 0) this.enqueue(batch);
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
		}
		if (nodeId >= 0 && nodeId - this.nodeArray.length <= 4096) {
			this.nodeArray[nodeId] = node;
		}
	}

	private getNode(nodeId: number): HostDOMNodeLike | undefined {
		if (nodeId >= 0 && nodeId < this.nodeArray.length) {
			const cached = this.nodeArray[nodeId];
			if (cached !== undefined) return cached;
		}
		return this.nodes.get(nodeId);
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
			if (count === 1) {
				const child = this.getNode(childIds[0]);
				if (child && child !== parent) {
					parent.appendChild(child);
				}
			} else if (count > 1) {
				const frag = this.hostDoc.createDocumentFragment!();
				let appended = 0;
				for (let i = 0; i < count; i++) {
					const child = this.getNode(childIds[i]);
					if (child && child !== parent) {
						frag.appendChild(child);
						appended++;
					}
				}
				if (appended > 0) {
					parent.appendChild(frag);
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

		let applied = 0;
		const len = this.pending.length;
		if (len > 0) {
			const batch = this.pending;
			this.pending = [];
			const coalesced = coalesceMutationBatch(batch);
			const coalescedLen = coalesced.length;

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

			if (this.sheetsDirty) {
				this.sheetsDirty = false;
				this.syncStyleSheets();
			}
			if (this.geometryCache) {
				this.syncGeometryCache();
			}
			if (this.onLayoutSync) {
				this.emitLayoutSync();
			}
			applied = coalescedLen;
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
		container.style.setProperty('display', 'block');

		const hostEl = container as unknown as HostElementLike;
		if (typeof hostEl.attachShadow !== 'function') {
			return null;
		}

		const isInertReplacement =
			this.inertNodeIds.has(nodeId) ||
			(targetNode as { tagName?: string }).tagName?.toLowerCase() ===
				'template';

		if (isInertReplacement) {
			if (this.writeNodeIdAttr) {
				container.setAttribute(this.nodeIdAttr, String(nodeId));
			}
			if (targetNode.parentNode) {
				targetNode.parentNode.insertBefore(container, targetNode);
				targetNode.parentNode.removeChild(targetNode);
			}
			this.setNode(nodeId, container, true);
			this.inertNodeIds.delete(nodeId);
		} else {
			targetNode.appendChild(container);
		}

		const childHost = new ViewportHost(hostEl, {
			baseUrl: this.baseUrl,
			resolveUrl: this.resolveUrl,
			hostDocument: this.hostDoc,
			scheduleFrame: this.scheduleFrame,
			cancelFrame: this.cancelFrame,
			namespaceCustomProps: this.namespaceCustomProps,
			scopeViewportUnits: this.scopeViewportUnits,
			...options,
			instanceId: childInstanceId,
		});

		this.childViewports.set(nodeId, childHost);
		this.childContainers.set(nodeId, container);
		return childHost;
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

	private applyCommand(cmd: MutationCommand): void {
		switch (cmd.op) {
			case MUTATION_OP.CREATE_EL: {
				if (cmd.nodeId === 0) return;
				const rawTag = cmd.tagName;
				const tag = rawTag.toLowerCase();
				if (SAFE_TAGS.has(tag)) {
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
					}
					if (this.writeNodeIdAttr) {
						el.setAttribute(this.nodeIdAttr, String(cmd.nodeId));
					}
					this.setNode(cmd.nodeId, el, true);
					if (tag === 'video' || tag === 'audio') {
						this.mediaNodeIds.add(cmd.nodeId);
						this.bindMediaElementListeners(cmd.nodeId, el);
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
				// Remap html/body/head and inert executable/embedded/style tags inside the host ShadowRoot.
				const isInert = INERT_TAGS.has(tag);
				const hostTag =
					tag === 'html' || tag === 'body' || tag === 'head'
						? 'div'
						: isInert
							? 'template'
							: tag;
				const el = this.hostDoc.createElement(hostTag);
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
					el.style.setProperty('display', 'none');
					if (isInert) {
						this.inertNodeIds.add(cmd.nodeId);
					}
				}
				this.setNode(cmd.nodeId, el, true);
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
				const rawName = cmd.name;
				if (rawName === this.nodeIdAttr) return;
				if (rawName === 'class') {
					this.applyClassAttr(cmd.nodeId, node, cmd.value);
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
				if (attrLower === 'class') {
					this.applyClassAttr(cmd.nodeId, node, cmd.value);
					return;
				}
				if (attrLower === 'style') {
					const safeStyle = this.rewriteInlineStyleAttr(cmd.value);
					node.setAttribute(rawName, safeStyle);
					return;
				}
				const outName = this.svgNodeIds.has(cmd.nodeId)
					? (SVG_CANONICAL_ATTRS.get(attrLower) ?? rawName)
					: rawName;
				if (SAFE_ATTRS.has(attrLower)) {
					node.setAttribute(outName, cmd.value);
					return;
				}
				let outValue = cmd.value;
				if (SINGLE_URL_ATTRS.has(attrLower)) {
					if (!isSafeUrlAttrValue(outValue)) return;
					if (
						this.resolveUrl &&
						(attrLower === 'src' || attrLower === 'poster') &&
						outValue
					) {
						const compactLower =
							stripAsciiControlAndSpace(outValue).toLowerCase();
						if (
							!compactLower.startsWith('blob:') &&
							!compactLower.startsWith('data:') &&
							!compactLower.startsWith('#')
						) {
							const resolved = this.resolveUrl(outValue, this.baseUrl);
							if (!isSafeUrlAttrValue(resolved)) return;
							outValue = resolved;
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
				} else if (attrLower === 'srcset') {
					if (!isSafeSrcsetAttrValue(cmd.value)) return;
				}
				node.setAttribute(outName, outValue);
				if (attrLower === 'src' && this.mediaNodeIds.has(cmd.nodeId)) {
					this.bindMediaElementListeners(cmd.nodeId, node);
				}
				return;
			}
			case MUTATION_OP.REMOVE_ATTR: {
				const node = this.getNode(cmd.nodeId) as HostDOMElementLike | undefined;
				if (!node || node.nodeType !== 1) return;
				const rawName = cmd.name;
				if (rawName === this.nodeIdAttr) return;
				if (rawName === 'class') {
					this.removeClassAttr(cmd.nodeId, node, rawName);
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
				} else {
					const outName = this.svgNodeIds.has(cmd.nodeId)
						? (SVG_CANONICAL_ATTRS.get(attrLower) ?? rawName)
						: rawName;
					node.removeAttribute(outName);
				}
				return;
			}
			case MUTATION_OP.APPEND: {
				const parent = this.getNode(cmd.parentId);
				const child = this.getNode(cmd.childId);
				if (parent && child) {
					parent.appendChild(child);
				}
				return;
			}
			case MUTATION_OP.INSERT_BEFORE: {
				const parent = this.getNode(cmd.parentId);
				const child = this.getNode(cmd.childId);
				const ref = this.getNode(cmd.refId) ?? null;
				if (parent && child) {
					parent.insertBefore(child, ref);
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
				return;
			}
			case MUTATION_OP.SET_TEXT: {
				const node = this.getNode(cmd.nodeId);
				if (node) node.textContent = cmd.text;
				return;
			}
			case MUTATION_OP.SET_STYLE: {
				const node = this.getNode(cmd.nodeId) as HostDOMElementLike | undefined;
				if (node && node.nodeType === 1) {
					const propName = this.namespaceCustomProps
						? namespaceCustomPropertyName(cmd.name, this.cssPrefix)
						: cmd.name;
					if (!cmd.value) {
						node.style.removeProperty(propName);
					} else {
						const safeValue = this.rewriteInlineStyleValue(cmd.value);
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
				}
				return;
			}
			case MUTATION_OP.SET_SHEET: {
				const scoped = scopeCSS(cmd.cssText, this.scopeCssOptions);
				this.sheets.set(cmd.sheetId, scoped.css);
				this.dirtySheetIds.add(cmd.sheetId);
				this.sheetsDirty = true;
				return;
			}
		}
	}

	private rewriteInlineStyleValue(rawValue: string): string {
		let value = rewriteCssUrls(rawValue, this.baseUrl, this.resolveUrl);
		if (this.namespaceCustomProps) {
			value = namespaceCustomPropertiesInValue(value, this.cssPrefix);
		}
		if (this.scopeViewportUnits) {
			value = scopeViewportUnitsInValue(value);
		}
		return value;
	}

	private rewriteInlineStyleAttr(rawStyle: string): string {
		if (!this.namespaceCustomProps && !this.scopeViewportUnits) {
			return rewriteCssUrls(rawStyle, this.baseUrl, this.resolveUrl);
		}
		const decls = parseDeclarations(rawStyle);
		if (decls.length === 0) {
			return rewriteCssUrls(rawStyle, this.baseUrl, this.resolveUrl);
		}
		let out = '';
		for (let i = 0; i < decls.length; i++) {
			const d = decls[i];
			const prop = this.namespaceCustomProps
				? namespaceCustomPropertyName(d.property, this.cssPrefix)
				: d.property;
			const val = this.rewriteInlineStyleValue(d.value);
			if (i > 0) out += ' ';
			out += `${prop}: ${val}${d.important ? ' !important' : ''};`;
		}
		return out;
	}

	private syncStyleSheets(): void {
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
			const constructed: CSSStyleSheet[] = [];
			for (const id of this.sheets.keys()) {
				const sheet = this.constructedSheets.get(id);
				if (sheet) constructed.push(sheet);
			}
			this.shadowRoot.adoptedStyleSheets = constructed;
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
			styleEl.textContent = css;
		}
		this.dirtySheetIds.clear();
	}

	private syncGeometryCache(): void {
		if (!this.geometryCache) return;
		const hasRect = typeof this.rootEl.getBoundingClientRect === 'function';
		for (const [nodeId, node] of this.nodes) {
			if (nodeId === 0 || node.nodeType !== 1) continue;
			if (!node.parentNode) {
				this.geometryCache.clearGeometry(nodeId);
				continue;
			}
			if (!hasRect) continue;
			const el = node as HostDOMElementLike;
			if (typeof el.getBoundingClientRect === 'function') {
				const rect = el.getBoundingClientRect();
				this.geometryCache.writeGeometry(nodeId, {
					x: rect.x,
					y: rect.y,
					width: rect.width,
					height: rect.height,
					scrollTop: el.scrollTop ?? 0,
					scrollLeft: el.scrollLeft ?? 0,
				});
			}
		}
	}

	private emitLayoutSync(): void {
		if (
			!this.onLayoutSync ||
			typeof this.rootEl.getBoundingClientRect !== 'function'
		) {
			return;
		}
		const entries: LayoutSyncEntry[] = [];
		for (const [nodeId, node] of this.nodes) {
			if (nodeId === 0 || node.nodeType !== 1 || !node.parentNode) continue;
			const el = node as HostDOMElementLike;
			if (typeof el.getBoundingClientRect === 'function') {
				const rect = el.getBoundingClientRect();
				entries.push({
					nodeId,
					x: rect.x,
					y: rect.y,
					width: rect.width,
					height: rect.height,
					scrollTop: el.scrollTop ?? 0,
					scrollLeft: el.scrollLeft ?? 0,
				});
			}
		}
		if (entries.length > 0) {
			this.onLayoutSync(entries);
		}
	}

	private findNodeId(start: unknown): number {
		let cur: any = start;
		while (cur) {
			const mapped = this.nodeIds.get(cur);
			if (mapped !== undefined) {
				return mapped;
			}
			if (typeof cur.getAttribute === 'function') {
				const attr = cur.getAttribute(this.nodeIdAttr);
				if (attr !== null) {
					const parsed = Number.parseInt(attr, 10);
					if (!Number.isNaN(parsed)) {
						return parsed;
					}
				}
			}
			cur = cur.parentNode ?? null;
		}
		return -1;
	}

	private handleShadowEvent(type: string, rawEvent: any): void {
		if (this.disposed) return;
		const rawTarget: any = rawEvent?.target ?? null;
		const nodeId = this.findNodeId(rawTarget);
		if (nodeId >= 0) {
			const target =
				rawTarget?.nodeType === 3
					? (rawTarget.parentNode ?? rawTarget)
					: rawTarget;
			const checkedVal =
				typeof target?.checked === 'boolean'
					? target.checked
					: typeof rawTarget?.checked === 'boolean'
						? rawTarget.checked
						: undefined;
			const forwarded: ForwardedViewportEvent = {
				type,
				nodeId,
				bubbles: Boolean(rawEvent?.bubbles ?? true),
				cancelable: Boolean(rawEvent?.cancelable ?? true),
				value: typeof target?.value === 'string' ? target.value : undefined,
				checked: checkedVal,
				key: typeof rawEvent?.key === 'string' ? rawEvent.key : undefined,
				clientX:
					typeof rawEvent?.clientX === 'number' ? rawEvent.clientX : undefined,
				clientY:
					typeof rawEvent?.clientY === 'number' ? rawEvent.clientY : undefined,
				movementX:
					typeof rawEvent?.movementX === 'number'
						? rawEvent.movementX
						: undefined,
				movementY:
					typeof rawEvent?.movementY === 'number'
						? rawEvent.movementY
						: undefined,
			};

			if (this.onEvent) {
				this.onEvent(forwarded);
			}

			if (this.virtualDocument && !this.virtualDocument.isDisposed) {
				const vNode = this.virtualDocument.getNodeById(nodeId);
				if (vNode) {
					const vEvent =
						forwarded.key !== undefined ||
						forwarded.clientX !== undefined ||
						forwarded.movementX !== undefined ||
						forwarded.movementY !== undefined ||
						forwarded.value !== undefined ||
						forwarded.checked !== undefined
							? new VirtualCustomEvent(type, {
									bubbles: forwarded.bubbles,
									cancelable: forwarded.cancelable,
									detail: forwarded,
								})
							: new VirtualEvent(type, {
									bubbles: forwarded.bubbles,
									cancelable: forwarded.cancelable,
								});
					vNode.dispatchEvent(vEvent);
				}
			}
		}

		// Stop composed UI events at the closed ShadowRoot boundary so they never
		// leak out to host or parent document listeners.
		if (
			STOP_PROPAGATION_EVENTS.has(type) &&
			typeof rawEvent?.stopPropagation === 'function'
		) {
			rawEvent.stopPropagation();
		}
		if (HOST_INTERACT_EVENTS.has(type)) {
			this.notifyHostInteract(type);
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
		options: HostOverlayOptions = {},
	): HostOverlayHandle | null {
		if (this.disposed || !slotId) return null;
		this.unmountHostOverlay(slotId);

		const slotEl = this.hostDoc.createElement('div');
		slotEl.setAttribute('data-stomp-host-overlay', slotId);
		slotEl.style.setProperty('box-sizing', 'border-box');
		slotEl.style.setProperty('pointer-events', 'auto');
		slotEl.style.setProperty('overflow', 'hidden');

		let nestedViewport: ViewportHost | null = null;
		if (options.createViewport) {
			nestedViewport = new ViewportHost(slotEl as unknown as HostElementLike, {
				instanceId: `${this.instanceId}:overlay:${slotId}`,
				baseUrl: options.viewportOptions?.baseUrl ?? this.baseUrl,
				hostDocument: this.hostDoc,
				resolveUrl: options.viewportOptions?.resolveUrl ?? this.resolveUrl,
				namespaceCustomProps:
					options.viewportOptions?.namespaceCustomProps ??
					this.namespaceCustomProps,
				scopeViewportUnits:
					options.viewportOptions?.scopeViewportUnits ??
					this.scopeViewportUnits,
				onHostInteract:
					options.viewportOptions?.onHostInteract ?? this.onHostInteract,
				...options.viewportOptions,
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
		if (options.replaceNodeId !== undefined) {
			const existing = this.getNode(options.replaceNodeId);
			if (existing && existing.parentNode) {
				slotEl.style.setProperty('display', 'block');
				existing.parentNode.insertBefore(slotEl, existing);
				existing.parentNode.removeChild(existing);
				mountedInline = true;
			}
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

		if (options.rect) {
			applyRect(options.rect);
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

	private extractBufferedRanges(
		target: { buffered?: TimeRanges } | null | undefined,
	): Array<[number, number]> {
		const out: Array<[number, number]> = [];
		try {
			const b = target?.buffered;
			if (!b || typeof b.length !== 'number') return out;
			for (let i = 0; i < b.length; i++) {
				out.push([b.start(i), b.end(i)]);
			}
		} catch {
			// SourceBuffer or media element may not be ready yet.
		}
		return out;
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
			'error',
		];
		const bound: Array<{ type: string; fn: () => void }> = [];
		for (const type of events) {
			const fn = (): void => {
				if (this.disposed) return;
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
					},
				});
			};
			mediaEl.addEventListener(type, fn);
			bound.push({ type, fn });
		}
		this.boundMediaNodes.set(nodeId, () => {
			if (typeof mediaEl.removeEventListener !== 'function') return;
			for (const item of bound) {
				mediaEl.removeEventListener(item.type, item.fn);
			}
		});
	}

	private flushSourceBufferQueue(entry: {
		sb: SourceBuffer;
		queue: Array<() => void>;
		msId: number;
		sbId: number;
	}): void {
		while (entry.queue.length > 0 && !entry.sb.updating) {
			const op = entry.queue.shift()!;
			try {
				op();
			} catch (err) {
				this.onMediaEvent?.({
					kind: 'sb',
					msId: entry.msId,
					sbId: entry.sbId,
					type: 'error',
					message: err instanceof Error ? err.message : String(err),
					buffered: this.extractBufferedRanges(entry.sb),
				});
				break;
			}
		}
	}

	handleMediaCommand(cmd: Record<string, unknown>): void {
		if (this.disposed || !cmd || typeof cmd !== 'object') return;
		const kind = String(cmd.type ?? cmd.cmd ?? cmd.action ?? '');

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
						this.onMediaEvent?.({
							kind: 'ms',
							msId,
							type: evType,
							readyState: ms.readyState,
						});
					};
					ms.addEventListener(evType, fn);
					cleanups.push(() => ms.removeEventListener(evType, fn));
				}
				this.mediaSourceCleanups.set(msId, cleanups);
				return;
			}
			case 'ms_add_sb': {
				const msId = Number(cmd.msId);
				const sbId = Number(cmd.sbId);
				const mimeType = String(cmd.mimeType ?? '');
				const ms = this.mediaSources.get(msId);
				if (!ms || !Number.isFinite(sbId) || !mimeType) return;
				let sb: SourceBuffer;
				try {
					sb = ms.addSourceBuffer(mimeType);
				} catch (err) {
					this.onMediaEvent?.({
						kind: 'sb',
						msId,
						sbId,
						type: 'error',
						message: err instanceof Error ? err.message : String(err),
						buffered: [],
					});
					return;
				}
				const entry = {
					sb,
					queue: [] as Array<() => void>,
					msId,
					sbId,
					cleanup: [] as Array<() => void>,
				};
				this.sourceBuffers.set(sbId, entry);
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
					entry.cleanup.push(() => sb.removeEventListener(evType, fn));
				}
				return;
			}
			case 'ms_append': {
				const sbId = Number(cmd.sbId);
				const entry = this.sourceBuffers.get(sbId);
				if (!entry) return;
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
				if (!entry || !Number.isFinite(start) || !Number.isFinite(end)) return;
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
				if (!entry) return;
				entry.queue.length = 0;
				try {
					entry.sb.abort();
				} catch {
					// Ignore if MediaSource is closed.
				}
				return;
			}
			case 'media_attach_ms': {
				const nodeId = Number(cmd.nodeId);
				const msId = Number(cmd.msId);
				const blobUrl = this.mediaSourceBlobUrls.get(msId);
				const el = this.resolveMediaElement(nodeId);
				if (!el || !blobUrl) return;
				this.mediaNodeIds.add(nodeId);
				this.bindMediaElementListeners(nodeId, el);
				(el as unknown as { src: string }).src = blobUrl;
				return;
			}
			case 'media_play': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) return;
				this.mediaNodeIds.add(nodeId);
				this.bindMediaElementListeners(nodeId, el);
				const mediaEl = el as unknown as { play?: () => Promise<void> };
				if (typeof mediaEl.play === 'function') {
					void Promise.resolve(mediaEl.play()).catch(() => {});
				}
				return;
			}
			case 'media_pause': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) return;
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
				if (!el || !Number.isFinite(time)) return;
				(el as unknown as { currentTime: number }).currentTime = Math.max(
					0,
					time,
				);
				return;
			}
			case 'media_load': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) return;
				this.mediaNodeIds.add(nodeId);
				this.bindMediaElementListeners(nodeId, el);
				const mediaEl = el as unknown as { load?: () => void };
				if (typeof mediaEl.load === 'function') {
					mediaEl.load();
				}
				return;
			}
			case 'media_set_prop': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) return;
				const prop = String(cmd.prop ?? cmd.name ?? '');
				const val = cmd.value;
				const mediaEl = el as unknown as Record<string, unknown>;
				switch (prop) {
					case 'muted':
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
						let resolvedSrc = rawSrc;
						if (this.resolveUrl && rawSrc) {
							const compactLower =
								stripAsciiControlAndSpace(rawSrc).toLowerCase();
							if (
								!compactLower.startsWith('blob:') &&
								!compactLower.startsWith('data:') &&
								!compactLower.startsWith('#')
							) {
								const next = this.resolveUrl(rawSrc, this.baseUrl);
								if (!isSafeUrlAttrValue(next)) return;
								resolvedSrc = next;
							}
						}
						this.mediaNodeIds.add(nodeId);
						this.bindMediaElementListeners(nodeId, el);
						mediaEl.src = resolvedSrc;
						break;
					}
				}
				return;
			}
			case 'pointer_lock': {
				const nodeId = Number(cmd.nodeId);
				const el = this.resolveMediaElement(nodeId);
				if (!el) return;
				const req = (el as unknown as { requestPointerLock?: () => unknown })
					.requestPointerLock;
				if (typeof req === 'function') {
					try {
						const res = req.call(el);
						if (res && typeof (res as Promise<unknown>).catch === 'function') {
							void (res as Promise<unknown>).catch(() => {});
						}
					} catch {
						// Ignore SecurityError / InvalidStateError when pointer lock is disallowed.
					}
				}
				return;
			}
			case 'pointer_unlock': {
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
		if (w <= 0 || h <= 0 || !pixels) return;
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

	measureNodeLayout(nodeId: number): MeasuredNodeLayout | null {
		if (this.disposed) return null;
		let node = this.getNode(nodeId);
		if (!node && this.pending.length > 0) {
			this.flush();
			node = this.getNode(nodeId);
		}
		if (!node || node.nodeType !== 1) return null;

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
		};
		const rect =
			typeof el.getBoundingClientRect === 'function'
				? el.getBoundingClientRect()
				: null;
		const x = rect?.x ?? rect?.left ?? 0;
		const y = rect?.y ?? rect?.top ?? 0;
		const width = rect?.width ?? el.offsetWidth ?? el.clientWidth ?? 0;
		const height = rect?.height ?? el.offsetHeight ?? el.clientHeight ?? 0;
		const top = rect?.top ?? y;
		const left = rect?.left ?? x;
		const right = rect?.right ?? left + width;
		const bottom = rect?.bottom ?? top + height;
		return {
			x,
			y,
			width,
			height,
			top,
			left,
			right,
			bottom,
			clientWidth: el.clientWidth ?? width,
			clientHeight: el.clientHeight ?? height,
			scrollWidth: el.scrollWidth ?? el.clientWidth ?? width,
			scrollHeight: el.scrollHeight ?? el.clientHeight ?? height,
			scrollTop: el.scrollTop ?? 0,
			scrollLeft: el.scrollLeft ?? 0,
			offsetWidth: el.offsetWidth ?? width,
			offsetHeight: el.offsetHeight ?? height,
		};
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.pendingFrameId !== null) {
			this.cancelFrame(this.pendingFrameId);
			this.pendingFrameId = null;
		}
		this.microtaskCancels.clear();
		this.pending.length = 0;
		this.pendingAppends.clear();
		this.pendingChildParent.clear();
		this.appendListPool.length = 0;

		for (const overlay of Array.from(this.hostOverlays.values())) {
			overlay.dispose();
		}
		this.hostOverlays.clear();
		this.hostOverlayLayer = null;

		for (const child of this.childViewports.values()) {
			child.dispose();
		}
		this.childViewports.clear();
		this.childContainers.clear();
		this.inertNodeIds.clear();
		this.svgNodeIds.clear();
		this.mediaNodeIds.clear();
		this.transferredCanvases.clear();

		for (const unbind of this.boundMediaNodes.values()) {
			unbind();
		}
		this.boundMediaNodes.clear();

		for (const entry of this.sourceBuffers.values()) {
			entry.queue.length = 0;
			for (const unbind of entry.cleanup) {
				unbind();
			}
		}
		this.sourceBuffers.clear();

		for (const cleanups of this.mediaSourceCleanups.values()) {
			for (const unbind of cleanups) {
				unbind();
			}
		}
		this.mediaSourceCleanups.clear();

		if (
			typeof URL !== 'undefined' &&
			typeof URL.revokeObjectURL === 'function'
		) {
			for (const blobUrl of this.mediaSourceBlobUrls.values()) {
				try {
					URL.revokeObjectURL(blobUrl);
				} catch {
					// Ignore revoke errors during teardown.
				}
			}
		}
		this.mediaSourceBlobUrls.clear();
		this.mediaSources.clear();

		for (const { type, fn, capture, target } of this.boundListeners) {
			if (target === 'doc') {
				this.hostDoc.removeEventListener?.(type, fn, capture);
			} else {
				this.shadowRoot.removeEventListener(type, fn, capture);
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

		this.nodes.clear();
		this.nodeArray.length = 0;
		this.sheets.clear();
		this.constructedSheets.clear();
		this.dirtySheetIds.clear();
		this.sheetsDirty = false;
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
