// No-iframe <stomp-viewport> host controller: mounts into a closed ShadowRoot,
// applies adoptedStyleSheets + CSS containment + root style reset, flushes
// batched MutationRing commands on requestAnimationFrame, forwards user events
// back to the virtual document, and disposes cleanly with zero side effects on
// module import.

import {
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
	key?: string;
	clientX?: number;
	clientY?: number;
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

export interface HostDocumentLike {
	createElement(tagName: string): HostDOMElementLike;
	createTextNode(data: string): HostDOMNodeLike;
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
	onEvent?: (event: ForwardedViewportEvent) => void;
	/**
	 * Invoked when a clamped UI interaction (`pointerdown`, `mousedown`,
	 * `click`, `focusin`) hits the closed ShadowRoot boundary, allowing host
	 * shells to update split-pane focus and dismiss menus without leaking guest
	 * DOM targets.
	 */
	onHostInteract?: (event: HostInteractEvent) => void;
	forwardedEvents?: string[];
	/** Custom DOM attribute for node IDs (default `'data-stomp-nid'`). */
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
	'focus',
	'blur',
];

const NODE_ID_ATTR = 'data-stomp-nid';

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

const SINGLE_URL_ATTRS = new Set([
	'href',
	'xlink:href',
	'src',
	'action',
	'formaction',
	'poster',
	'data',
]);

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i;

function stripAsciiControlAndSpace(input: string): string {
	let out = '';
	for (let i = 0; i < input.length; i++) {
		if (input.charCodeAt(i) > 0x20) out += input[i];
	}
	return out;
}

function isAsciiControlOrSpace(ch: string): boolean {
	return ch.length > 0 && ch.charCodeAt(0) <= 0x20;
}

function isSafeUrlAttrValue(raw: string): boolean {
	const compact = stripAsciiControlAndSpace(raw);
	if (!compact || compact.startsWith('#')) return true;
	const lower = compact.toLowerCase();
	if (
		lower.startsWith('http:') ||
		lower.startsWith('https:') ||
		lower.startsWith('mailto:') ||
		lower.startsWith('tel:')
	) {
		return true;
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
		while (i < len && (raw[i] === ',' || isAsciiControlOrSpace(raw[i]))) i++;
		if (i >= len) break;
		const urlStart = i;
		while (i < len && !isAsciiControlOrSpace(raw[i])) {
			if (raw[i] === ',') {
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
		while (i < len && raw[i] !== ',') i++;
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
	private readonly sheets = new Map<number, string>();
	private readonly fallbackStyleNodes = new Map<number, HostDOMElementLike>();
	private readonly boundListeners: Array<{
		type: string;
		fn: (ev: any) => void;
		capture: boolean;
	}> = [];
	private readonly pending: MutationCommand[] = [];
	private readonly scheduleFrame: (cb: () => void) => number;
	private readonly cancelFrame: (id: number) => void;
	private readonly resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	private readonly virtualDocument?: VirtualDocument;
	private readonly geometryCache?: LayoutGeometryCache;
	private readonly onEvent?: (event: ForwardedViewportEvent) => void;
	private readonly onHostInteract?: (event: HostInteractEvent) => void;
	private readonly nodeIdAttr: string;
	private readonly rootClass: string;
	private readonly htmlClass: string;
	private readonly bodyClass: string;
	private readonly namespaceCustomProps: boolean;
	private readonly scopeViewportUnits: boolean;
	private readonly cssPrefix: string;
	private readonly rootRoles = new Map<number, string>();
	private readonly inertNodeIds = new Set<number>();
	private readonly childViewports = new Map<number, ViewportHost>();
	private readonly childContainers = new Map<number, HostDOMElementLike>();
	private readonly hostOverlays = new Map<string, HostOverlayHandle>();
	private hostOverlayLayer: HostDOMElementLike | null = null;
	private readonly sharedKeyframes = new Map<string, string>();
	private readonly sharedFonts = new Map<string, string>();

	private pendingFrameId: number | null = null;
	private disposed = false;

	constructor(hostElement: HostElementLike, options: ViewportHostOptions) {
		this.hostEl = hostElement;
		this.instanceId = options.instanceId;
		this.baseUrl = options.baseUrl;
		this.resolveUrl = options.resolveUrl;
		this.virtualDocument = options.virtualDocument;
		this.geometryCache = options.geometryCache;
		this.onEvent = options.onEvent;
		this.onHostInteract = options.onHostInteract;
		this.nodeIdAttr = options.nodeIdAttr ?? NODE_ID_ATTR;
		this.rootClass = options.rootClass ?? 'stomp-root';
		this.htmlClass = options.htmlClass ?? 'stomp-html';
		this.bodyClass = options.bodyClass ?? 'stomp-body';
		this.namespaceCustomProps = options.namespaceCustomProps !== false;
		this.scopeViewportUnits = options.scopeViewportUnits !== false;
		this.cssPrefix = makeSafeCssPrefix(this.instanceId);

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
		this.rootEl.className = this.rootClass;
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
		this.nodes.set(0, this.rootEl);

		// Apply host reset stylesheet via adoptedStyleSheets when supported.
		this.sheets.set(
			0,
			buildHostResetCSS({
				rootClass: this.rootClass,
				htmlClass: this.htmlClass,
				bodyClass: this.bodyClass,
			}),
		);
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
		this.pendingFrameId = this.scheduleFrame(() => {
			this.pendingFrameId = null;
			this.flush();
		});
	}

	flush(): number {
		if (this.disposed) return 0;
		if (this.pendingFrameId !== null) {
			this.cancelFrame(this.pendingFrameId);
			this.pendingFrameId = null;
		}

		let applied = 0;
		if (this.pending.length > 0) {
			const batch = this.pending.splice(0, this.pending.length);
			let sheetsChanged = false;

			for (let i = 0; i < batch.length; i++) {
				const cmd = batch[i];
				if (this.applyCommand(cmd)) {
					sheetsChanged = true;
				}
			}

			if (sheetsChanged) {
				this.syncStyleSheets();
			}
			this.syncGeometryCache();
			applied = batch.length;
		}

		for (const child of this.childViewports.values()) {
			applied += child.flush();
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
		const targetNode = this.nodes.get(nodeId) as HostDOMElementLike | undefined;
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
			container.setAttribute(this.nodeIdAttr, String(nodeId));
			if (targetNode.parentNode) {
				targetNode.parentNode.insertBefore(container, targetNode);
				targetNode.parentNode.removeChild(targetNode);
			}
			this.nodes.set(nodeId, container);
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
			if (container.parentNode && this.nodes.get(nodeId) !== container) {
				container.parentNode.removeChild(container);
			}
			this.childContainers.delete(nodeId);
		}
	}

	getChildViewport(nodeId: number): ViewportHost | undefined {
		return this.childViewports.get(nodeId);
	}

	private applyCommand(cmd: MutationCommand): boolean {
		switch (cmd.op) {
			case MUTATION_OP.CREATE_EL: {
				if (cmd.nodeId === 0) return false;
				const tag = cmd.tagName.toLowerCase();
				// Remap html/body/head and inert executable/embedded/style tags inside the host ShadowRoot.
				const isInert = INERT_TAGS.has(tag);
				const hostTag =
					tag === 'html' || tag === 'body' || tag === 'head'
						? 'div'
						: isInert
							? 'template'
							: tag;
				const el = this.hostDoc.createElement(hostTag);
				el.setAttribute(this.nodeIdAttr, String(cmd.nodeId));
				if (tag === 'html') {
					el.className = this.htmlClass;
					this.rootRoles.set(cmd.nodeId, this.htmlClass);
				} else if (tag === 'body') {
					el.className = this.bodyClass;
					this.rootRoles.set(cmd.nodeId, this.bodyClass);
				} else if (tag === 'head' || isInert) {
					el.style.setProperty('display', 'none');
					if (isInert) {
						this.inertNodeIds.add(cmd.nodeId);
					}
				}
				this.nodes.set(cmd.nodeId, el);
				return false;
			}
			case MUTATION_OP.CREATE_TEXT: {
				if (cmd.nodeId === 0) return false;
				const text = this.hostDoc.createTextNode(cmd.text);
				this.nodes.set(cmd.nodeId, text);
				return false;
			}
			case MUTATION_OP.SET_ATTR: {
				const node = this.nodes.get(cmd.nodeId) as
					HostDOMElementLike | undefined;
				if (!node || node.nodeType !== 1) return false;
				const attrLower = cmd.name.toLowerCase();
				// Prevent guest DOM from overwriting node-id routing, srcdoc, or executing host inline JS.
				if (
					attrLower === this.nodeIdAttr ||
					attrLower === 'srcdoc' ||
					attrLower.startsWith('on')
				) {
					return false;
				}
				if (SINGLE_URL_ATTRS.has(attrLower)) {
					if (!isSafeUrlAttrValue(cmd.value)) return false;
				} else if (attrLower === 'ping') {
					let start = 0;
					const val = cmd.value;
					for (let j = 0; j <= val.length; j++) {
						if (j === val.length || isAsciiControlOrSpace(val[j])) {
							if (j > start && !isSafeUrlAttrValue(val.slice(start, j))) {
								return false;
							}
							start = j + 1;
						}
					}
				} else if (attrLower === 'srcset') {
					if (!isSafeSrcsetAttrValue(cmd.value)) return false;
				}
				if (attrLower === 'class') {
					const roleClass = this.rootRoles.get(cmd.nodeId);
					const preserve = roleClass ? `${roleClass} ` : '';
					node.className = `${preserve}${cmd.value}`.trim();
				} else if (attrLower === 'style') {
					const safeStyle = this.rewriteInlineStyleAttr(cmd.value);
					node.setAttribute(cmd.name, safeStyle);
				} else {
					node.setAttribute(cmd.name, cmd.value);
				}
				return false;
			}
			case MUTATION_OP.REMOVE_ATTR: {
				const node = this.nodes.get(cmd.nodeId) as
					HostDOMElementLike | undefined;
				if (node && node.nodeType === 1) {
					const attrLower = cmd.name.toLowerCase();
					if (attrLower === this.nodeIdAttr) return false;
					if (attrLower === 'class') {
						const roleClass = this.rootRoles.get(cmd.nodeId);
						if (roleClass) {
							node.className = roleClass;
						} else {
							node.removeAttribute(cmd.name);
						}
					} else {
						node.removeAttribute(cmd.name);
					}
				}
				return false;
			}
			case MUTATION_OP.APPEND: {
				const parent = this.nodes.get(cmd.parentId);
				const child = this.nodes.get(cmd.childId);
				if (parent && child) {
					parent.appendChild(child);
				}
				return false;
			}
			case MUTATION_OP.INSERT_BEFORE: {
				const parent = this.nodes.get(cmd.parentId);
				const child = this.nodes.get(cmd.childId);
				const ref = this.nodes.get(cmd.refId) ?? null;
				if (parent && child) {
					parent.insertBefore(child, ref);
				}
				return false;
			}
			case MUTATION_OP.REMOVE: {
				const parent = this.nodes.get(cmd.parentId);
				const child = this.nodes.get(cmd.childId);
				if (parent && child && child.parentNode === parent) {
					parent.removeChild(child);
				}
				return false;
			}
			case MUTATION_OP.SET_TEXT: {
				const node = this.nodes.get(cmd.nodeId);
				if (node) node.textContent = cmd.text;
				return false;
			}
			case MUTATION_OP.SET_STYLE: {
				const node = this.nodes.get(cmd.nodeId) as
					HostDOMElementLike | undefined;
				if (node && node.nodeType === 1) {
					const propName = this.namespaceCustomProps
						? namespaceCustomPropertyName(cmd.name, this.cssPrefix)
						: cmd.name;
					if (!cmd.value) {
						node.style.removeProperty(propName);
					} else {
						const safeValue = this.rewriteInlineStyleValue(cmd.value);
						const impMatch = /\s*!\s*important\s*$/i.exec(safeValue);
						if (impMatch) {
							const cleanVal = safeValue.slice(0, impMatch.index).trim();
							node.style.setProperty(propName, cleanVal, 'important');
						} else {
							node.style.setProperty(propName, safeValue);
						}
					}
				}
				return false;
			}
			case MUTATION_OP.SET_SHEET: {
				const scoped = scopeCSS(cmd.cssText, {
					instanceId: this.instanceId,
					baseUrl: this.baseUrl,
					resolveUrl: this.resolveUrl,
					htmlClass: this.htmlClass,
					bodyClass: this.bodyClass,
					sharedKeyframes: this.sharedKeyframes,
					sharedFonts: this.sharedFonts,
					namespaceCustomProps: this.namespaceCustomProps,
					scopeViewportUnits: this.scopeViewportUnits,
				});
				this.sheets.set(cmd.sheetId, scoped.css);
				return true;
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
		return decls
			.map((d) => {
				const prop = this.namespaceCustomProps
					? namespaceCustomPropertyName(d.property, this.cssPrefix)
					: d.property;
				const val = this.rewriteInlineStyleValue(d.value);
				return `${prop}: ${val}${d.important ? ' !important' : ''};`;
			})
			.join(' ');
	}

	private syncStyleSheets(): void {
		const texts = Array.from(this.sheets.values());
		if (
			typeof CSSStyleSheet !== 'undefined' &&
			typeof CSSStyleSheet.prototype.replaceSync === 'function' &&
			'adoptedStyleSheets' in this.shadowRoot &&
			Array.isArray(this.shadowRoot.adoptedStyleSheets)
		) {
			const constructed: CSSStyleSheet[] = [];
			for (const css of texts) {
				const sheet = new CSSStyleSheet();
				if (typeof sheet.replaceSync === 'function') {
					sheet.replaceSync(css);
					constructed.push(sheet);
				}
			}
			this.shadowRoot.adoptedStyleSheets = constructed;
			return;
		}

		// Fallback inside the closed shadow root when CSSStyleSheet.replaceSync is
		// absent (e.g. headless mock environments). Never touches the host document.
		for (const [id, css] of this.sheets) {
			let styleEl = this.fallbackStyleNodes.get(id);
			if (!styleEl) {
				styleEl = this.hostDoc.createElement('style');
				this.shadowRoot.appendChild(styleEl);
				this.fallbackStyleNodes.set(id, styleEl);
			}
			styleEl.textContent = css;
		}
	}

	private syncGeometryCache(): void {
		if (!this.geometryCache) return;
		for (const [nodeId, node] of this.nodes) {
			if (nodeId === 0 || node.nodeType !== 1) continue;
			if (!node.parentNode) {
				this.geometryCache.clearGeometry(nodeId);
				continue;
			}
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

	private handleShadowEvent(type: string, rawEvent: any): void {
		if (this.disposed) return;
		let target: any = rawEvent?.target ?? null;
		let nodeId = -1;
		while (target) {
			if (typeof target.getAttribute === 'function') {
				const attr = target.getAttribute(this.nodeIdAttr);
				if (attr !== null) {
					nodeId = Number.parseInt(attr, 10);
					break;
				}
			}
			target = target.parentNode ?? null;
		}
		if (nodeId >= 0) {
			const forwarded: ForwardedViewportEvent = {
				type,
				nodeId,
				bubbles: Boolean(rawEvent?.bubbles ?? true),
				cancelable: Boolean(rawEvent?.cancelable ?? true),
				value: typeof target?.value === 'string' ? target.value : undefined,
				key: typeof rawEvent?.key === 'string' ? rawEvent.key : undefined,
				clientX:
					typeof rawEvent?.clientX === 'number' ? rawEvent.clientX : undefined,
				clientY:
					typeof rawEvent?.clientY === 'number' ? rawEvent.clientY : undefined,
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
						forwarded.value !== undefined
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
			const existing = this.nodes.get(options.replaceNodeId);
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

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.pendingFrameId !== null) {
			this.cancelFrame(this.pendingFrameId);
			this.pendingFrameId = null;
		}
		this.microtaskCancels.clear();
		this.pending.length = 0;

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

		for (const { type, fn, capture } of this.boundListeners) {
			this.shadowRoot.removeEventListener(type, fn, capture);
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
		this.sheets.clear();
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
