// Cross-worker iframe postMessage + MessageChannel/MessagePort relay,
// URL fragment preservation, and iframe presentation-attribute helpers
// for Worker/Shadow mode (reCAPTCHA, hCaptcha, Turnstile, BotGuard).

import {
	createVirtualMessageChannel,
	VirtualMessagePort,
} from '../realm/mdnIndexedDbAndWorkers';
import { fastCanonicalOrigin } from '../urlShape';

const INLINE_BORDER_RE = /(?:^|;)\s*border(?:-width|-style)?\s*:/;
const INLINE_OVERFLOW_RE = /(?:^|;)\s*overflow\s*:/;

export const WIDGET_BRIDGE_KIND = {
	FRAME_POST_MESSAGE: 'WIDGET_FRAME_POST_MESSAGE',
	PORT_MESSAGE: 'WIDGET_PORT_MESSAGE',
	PORT_CLOSE: 'WIDGET_PORT_CLOSE',
} as const;

export type WidgetBridgeDirection =
	'parent-to-child' | 'child-to-parent' | 'sibling-to-sibling';

export interface WidgetFramePostMessageEnvelope {
	readonly kind: typeof WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE;
	readonly type: typeof WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE;
	readonly direction: WidgetBridgeDirection;
	readonly nodeId: number;
	readonly targetNodeId?: number;
	readonly targetFrameName?: string;
	readonly data: unknown;
	readonly sourceOrigin: string;
	readonly targetOrigin: string;
	readonly portIds: readonly string[];
}

export interface WidgetPortMessageEnvelope {
	readonly kind: typeof WIDGET_BRIDGE_KIND.PORT_MESSAGE;
	readonly type: typeof WIDGET_BRIDGE_KIND.PORT_MESSAGE;
	readonly direction: WidgetBridgeDirection;
	readonly nodeId: number;
	readonly targetNodeId?: number;
	readonly targetFrameName?: string;
	readonly portId: string;
	readonly data: unknown;
	readonly portIds: readonly string[];
}

export interface WidgetPortCloseEnvelope {
	readonly kind: typeof WIDGET_BRIDGE_KIND.PORT_CLOSE;
	readonly type: typeof WIDGET_BRIDGE_KIND.PORT_CLOSE;
	readonly direction: WidgetBridgeDirection;
	readonly nodeId: number;
	readonly targetNodeId?: number;
	readonly targetFrameName?: string;
	readonly portId: string;
}

export type WidgetBridgeEnvelope =
	| WidgetFramePostMessageEnvelope
	| WidgetPortMessageEnvelope
	| WidgetPortCloseEnvelope;

export interface ParsedPostMessageArgs {
	readonly targetOrigin: string;
	readonly transfer: readonly unknown[];
}

export interface WidgetPortMessageEventLike {
	readonly data?: unknown;
	readonly ports?: readonly unknown[];
}

export interface WidgetPortLike {
	postMessage(data: unknown, transfer?: unknown[]): void;
	start?(): void;
	close?(): void;
	addEventListener?(type: string, listener: (ev: any) => void): void;
	removeEventListener?(type: string, listener: (ev: any) => void): void;
	onmessage?: ((ev: any) => void) | null;
}

export interface PresentationElementLike {
	readonly attributes?: ArrayLike<{ name: string; value: string }>;
	getAttribute?(name: string): string | null;
	setAttribute(name: string, value: string): void;
	removeAttribute?(name: string): void;
	readonly style: {
		cssText?: string;
		getPropertyValue?(name: string): string;
		setProperty(name: string, value: string, priority?: string): void;
		removeProperty?(name: string): string | void;
	};
}

export interface WidgetPostMessageRelayOptions {
	readonly ownerId: string;
	readonly sendEnvelope: (envelope: WidgetBridgeEnvelope) => void;
}

interface BridgedPortRecord {
	readonly portId: string;
	readonly peerKey: string;
	readonly direction: WidgetBridgeDirection;
	readonly nodeId: number;
	readonly targetNodeId?: number;
	readonly targetFrameName?: string;
	readonly port: WidgetPortLike;
	readonly onMessage: (ev: {
		data?: unknown;
		ports?: readonly unknown[];
	}) => void;
	readonly usedAddEventListener: boolean;
	closed: boolean;
}

export function normalizeOrigin(input: string): string {
	if (!input || input === 'null' || input.indexOf(':') === -1) return 'null';
	const fast = fastCanonicalOrigin(input);
	if (fast !== null) return fast;
	try {
		const parsed = new URL(input);
		return parsed.origin || 'null';
	} catch {
		return 'null';
	}
}

export function parsePostMessageArgs(
	targetOriginOrOptions:
		| string
		| { targetOrigin?: string; transfer?: readonly unknown[] }
		| undefined,
	transferArg?: readonly unknown[],
): ParsedPostMessageArgs {
	let targetOrigin = '*';
	let transfer: readonly unknown[] = [];

	if (typeof targetOriginOrOptions === 'string') {
		targetOrigin = targetOriginOrOptions;
		if (Array.isArray(transferArg)) {
			transfer = transferArg;
		}
	} else if (
		targetOriginOrOptions &&
		typeof targetOriginOrOptions === 'object'
	) {
		const rawTargetOrigin = targetOriginOrOptions.targetOrigin;
		targetOrigin = typeof rawTargetOrigin === 'string' ? rawTargetOrigin : '/';
		const rawTransfer = targetOriginOrOptions.transfer;
		if (Array.isArray(rawTransfer)) {
			transfer = rawTransfer;
		} else if (Array.isArray(transferArg)) {
			transfer = transferArg;
		}
	} else if (targetOriginOrOptions !== undefined) {
		targetOrigin = String(targetOriginOrOptions);
	}

	if (typeof targetOrigin !== 'string' || targetOrigin.length === 0) {
		throw new SyntaxError(
			`Failed to execute 'postMessage': Invalid target origin '${String(targetOrigin)}'.`,
		);
	}

	if (targetOrigin !== '*' && targetOrigin !== '/') {
		if (targetOrigin.indexOf(':') === -1) {
			throw new SyntaxError(
				`Failed to execute 'postMessage': Invalid target origin '${targetOrigin}'.`,
			);
		}
		const fast = fastCanonicalOrigin(targetOrigin);
		if (fast !== null) {
			targetOrigin = fast;
		} else {
			let parsed: URL;
			try {
				parsed = new URL(targetOrigin);
			} catch {
				throw new SyntaxError(
					`Failed to execute 'postMessage': Invalid target origin '${targetOrigin}'.`,
				);
			}
			if (!parsed.origin || parsed.origin === 'null') {
				throw new SyntaxError(
					`Failed to execute 'postMessage': Invalid target origin '${targetOrigin}'.`,
				);
			}
			targetOrigin = parsed.origin;
		}
	}

	return { targetOrigin, transfer };
}

export function matchesTargetOrigin(
	targetOrigin: string,
	senderOrigin: string,
	receiverOrigin: string,
): boolean {
	if (targetOrigin === '*') return true;
	const normReceiver = normalizeOrigin(receiverOrigin);
	if (normReceiver === 'null') return false;
	if (targetOrigin === '/') {
		const normSender = normalizeOrigin(senderOrigin);
		return normSender !== 'null' && normSender === normReceiver;
	}
	const normTarget = normalizeOrigin(targetOrigin);
	return normTarget !== 'null' && normTarget === normReceiver;
}

const PLAIN_CLONE_FALLBACK = Symbol('plain-clone-fallback');

function clonePlainJson(
	value: unknown,
	depth: number,
	seen: Set<object> | null,
): unknown {
	if (depth > 24) return PLAIN_CLONE_FALLBACK;
	if (
		value === null ||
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
			const c = clonePlainJson(elem, depth + 1, visited);
			if (c === PLAIN_CLONE_FALLBACK) return PLAIN_CLONE_FALLBACK;
			out[i] = c;
		}
		return out;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return PLAIN_CLONE_FALLBACK;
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
		const c = clonePlainJson(prop, depth + 1, visited);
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

export function safeCloneWidgetPayload(value: unknown): unknown {
	if (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		return value;
	}
	const fast = clonePlainJson(value, 0, null);
	if (fast !== PLAIN_CLONE_FALLBACK) return fast;
	if (typeof structuredClone === 'function') {
		try {
			return structuredClone(value);
		} catch {
			// Fall back to JSON-safe clone for objects with non-cloneable fields.
		}
	}
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return String(value);
	}
}

export function isWidgetPortLike(value: unknown): value is WidgetPortLike {
	if (!value || typeof value !== 'object') return false;
	if (value instanceof VirtualMessagePort) return true;
	const rec = value as Record<string, unknown>;
	return (
		typeof rec.postMessage === 'function' &&
		(typeof rec.start === 'function' ||
			typeof rec.close === 'function' ||
			'onmessage' in rec)
	);
}

/**
 * Preserves the `#fragment` (`location.hash`) from `requestedUrl` onto
 * `finalUrl` when `finalUrl` (typically from an HTTP response URL) lacks one.
 * Required by hCaptcha (`hcaptcha.html#frame=checkbox&...`) and hash-routed
 * widget frames.
 */
export function preserveUrlFragment(
	requestedUrl: string,
	finalUrl: string,
): string {
	const req = typeof requestedUrl === 'string' ? requestedUrl.trim() : '';
	const fin = typeof finalUrl === 'string' ? finalUrl.trim() : '';
	if (!fin) return req;
	if (!req) return fin;
	const finHashIdx = fin.indexOf('#');
	if (finHashIdx !== -1 && finHashIdx < fin.length - 1) {
		return fin;
	}
	const reqHashIdx = req.indexOf('#');
	if (reqHashIdx === -1) {
		return fin;
	}
	const fragment = req.slice(reqHashIdx);
	const base = finHashIdx !== -1 ? fin.slice(0, finHashIdx) : fin;
	return `${base}${fragment}`;
}

function isDimensionAttrUnitRange(
	s: string,
	start: number,
	end: number,
): boolean {
	const ulen = end - start;
	if (ulen === 1) return s.charCodeAt(start) === 37;
	if (ulen === 2) {
		const a = s.charCodeAt(start) | 32;
		const b = s.charCodeAt(start + 1) | 32;
		return (
			(a === 112 && (b === 120 || b === 116 || b === 99)) || // px, pt, pc
			(a === 101 && (b === 109 || b === 120)) || // em, ex
			(a === 118 && (b === 119 || b === 104)) || // vw, vh
			(a === 99 && (b === 104 || b === 109)) || // ch, cm
			(a === 109 && b === 109) || // mm
			(a === 105 && b === 110) // in
		);
	}
	if (ulen === 3) {
		return (
			(s.charCodeAt(start) | 32) === 114 &&
			(s.charCodeAt(start + 1) | 32) === 101 &&
			(s.charCodeAt(start + 2) | 32) === 109
		);
	}
	if (ulen === 4) {
		const a = s.charCodeAt(start) | 32;
		const b = s.charCodeAt(start + 1) | 32;
		const c = s.charCodeAt(start + 2) | 32;
		const d = s.charCodeAt(start + 3) | 32;
		return (
			a === 118 &&
			b === 109 &&
			(c === 105 || c === 97) &&
			(c === 105 ? d === 110 : d === 120)
		);
	}
	return false;
}

/**
 * Normalizes an HTML `width` or `height` presentation attribute (e.g. `"304"`,
 * `"304px"`, `"100%"`, `"0"`) into a CSS length string.
 */
export function normalizeDimensionAttr(raw: string): string | null {
	const trimmed = String(raw ?? '').trim();
	const len = trimmed.length;
	if (len === 0) return null;
	let i = 0;
	while (i < len) {
		const c = trimmed.charCodeAt(i);
		if (c >= 48 && c <= 57) i++;
		else break;
	}
	if (i === 0) return null;
	if (i === len) return `${trimmed}px`;
	if (trimmed.charCodeAt(i) === 46) {
		i++;
		const fracStart = i;
		while (i < len) {
			const c = trimmed.charCodeAt(i);
			if (c >= 48 && c <= 57) i++;
			else break;
		}
		if (i === fracStart) return null;
		if (i === len) return `${trimmed}px`;
	}
	return isDimensionAttrUnitRange(trimmed, i, len) ? trimmed : null;
}

const IFRAME_COPIED_ATTRS = new Set([
	'class',
	'id',
	'title',
	'name',
	'role',
	'width',
	'height',
	'frameborder',
	'scrolling',
	'allow',
	'tabindex',
]);

function isIframeCopiedAttr(lower: string): boolean {
	switch (lower) {
		case 'class':
		case 'id':
		case 'title':
		case 'name':
		case 'role':
		case 'width':
		case 'height':
		case 'frameborder':
		case 'scrolling':
		case 'allow':
		case 'tabindex':
			return true;
		default:
			return false;
	}
}

function isStyleWs(c: number): boolean {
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

function hasExplicitStyleDecl(style: string, prop: string): boolean {
	const len = style.length;
	const pLen = prop.length;
	let pos = 0;
	while (pos < len) {
		const idx = style.indexOf(prop, pos);
		if (idx === -1) return false;
		let j = idx - 1;
		while (j >= 0 && isStyleWs(style.charCodeAt(j))) j--;
		if (j < 0 || style.charCodeAt(j) === 59) {
			let k = idx + pLen;
			while (k < len && isStyleWs(style.charCodeAt(k))) k++;
			if (k < len && style.charCodeAt(k) === 58) return true;
		}
		pos = idx + 1;
	}
	return false;
}

/**
 * Syncs a single iframe HTML presentation attribute (`width`, `height`,
 * `frameborder`, `scrolling`) onto the replacement container's CSS style
 * without clobbering an explicit inline `style` declaration.
 */
export function syncIframePresentationAttribute(
	targetEl: PresentationElementLike,
	attrName: string,
	value: string | null,
	explicitInlineStyle?: string | null,
): void {
	let lower: string;
	switch (attrName.length) {
		case 5:
			if (attrName === 'width') lower = 'width';
			else if (
				(attrName.charCodeAt(0) | 32) === 119 &&
				attrName.toLowerCase() === 'width'
			) {
				lower = 'width';
			} else return;
			break;
		case 6:
			if (attrName === 'height') lower = 'height';
			else if (
				(attrName.charCodeAt(0) | 32) === 104 &&
				attrName.toLowerCase() === 'height'
			) {
				lower = 'height';
			} else return;
			break;
		case 9:
			if (attrName === 'scrolling') lower = 'scrolling';
			else if (
				(attrName.charCodeAt(0) | 32) === 115 &&
				attrName.toLowerCase() === 'scrolling'
			) {
				lower = 'scrolling';
			} else return;
			break;
		case 11:
			if (attrName === 'frameborder') lower = 'frameborder';
			else if (
				(attrName.charCodeAt(0) | 32) === 102 &&
				attrName.toLowerCase() === 'frameborder'
			) {
				lower = 'frameborder';
			} else return;
			break;
		default:
			return;
	}
	const inlineStyle = (
		explicitInlineStyle ??
		targetEl.getAttribute?.('style') ??
		targetEl.style.cssText ??
		''
	).toLowerCase();

	if (lower === 'width' || lower === 'height') {
		if (hasExplicitStyleDecl(inlineStyle, lower)) return;
		if (value === null || value === '') {
			targetEl.style.removeProperty?.(lower);
			return;
		}
		const cssVal = normalizeDimensionAttr(value);
		if (cssVal) {
			targetEl.style.setProperty(lower, cssVal);
		}
		return;
	}

	if (lower === 'frameborder') {
		const hasExplicitBorder =
			inlineStyle.indexOf('border') !== -1 &&
			INLINE_BORDER_RE.test(inlineStyle);
		if (hasExplicitBorder) return;
		if (value === null || value === '') {
			targetEl.style.removeProperty?.('border');
			return;
		}
		if (value === '0' || value === 'no') {
			targetEl.style.setProperty('border', '0');
			return;
		}
		if (value === '1' || value === 'yes') {
			return;
		}
		const trimmed = String(value).trim().toLowerCase();
		if (trimmed === '0' || trimmed === 'no') {
			targetEl.style.setProperty('border', '0');
		} else if (trimmed === '') {
			targetEl.style.removeProperty?.('border');
		}
		return;
	}

	if (lower === 'scrolling') {
		const isAutoOrEmpty = value === null || value === '' || value === 'auto';
		const trimmed = isAutoOrEmpty ? '' : String(value).trim().toLowerCase();
		if (isAutoOrEmpty || trimmed === '' || trimmed === 'auto') {
			const explicitHasOverflow =
				explicitInlineStyle !== undefined &&
				explicitInlineStyle !== null &&
				inlineStyle.indexOf('overflow') !== -1 &&
				INLINE_OVERFLOW_RE.test(inlineStyle);
			if (!explicitHasOverflow) {
				targetEl.style.removeProperty?.('overflow');
			}
			return;
		}
		const hasExplicitOverflow =
			inlineStyle.indexOf('overflow') !== -1 &&
			INLINE_OVERFLOW_RE.test(inlineStyle);
		if (hasExplicitOverflow) return;
		if (trimmed === 'no') {
			targetEl.style.setProperty('overflow', 'hidden');
		} else if (trimmed === 'yes') {
			targetEl.style.setProperty('overflow', 'scroll');
		}
	}
}

/**
 * Copies presentation and identity attributes from a replaced `<template>`
 * iframe placeholder onto its mounted `<div data-stomp-child-viewport>`
 * container so widget geometry (`width`, `height`, inline `style`, `class`,
 * `id`, `frameborder`) is preserved verbatim.
 */
export function copyIframePresentationAttributes(
	sourceEl: PresentationElementLike,
	targetEl: PresentationElementLike,
): void {
	let explicitStyle = '';
	const deferredPresentation: Array<{ name: string; value: string }> = [];

	const attrs = sourceEl.attributes;
	if (attrs && typeof attrs.length === 'number') {
		for (let i = 0; i < attrs.length; i++) {
			const entry = attrs[i];
			if (!entry || !entry.name) continue;
			const lower = entry.name.toLowerCase();
			if (lower === 'style') {
				explicitStyle = entry.value;
				continue;
			}
			if (
				isIframeCopiedAttr(lower) ||
				lower.startsWith('aria-') ||
				(lower.startsWith('data-') &&
					lower !== 'data-stomp-child-viewport' &&
					lower !== 'data-stomp-node-id')
			) {
				targetEl.setAttribute(entry.name, entry.value);
				if (
					lower === 'width' ||
					lower === 'height' ||
					lower === 'frameborder' ||
					lower === 'scrolling'
				) {
					deferredPresentation.push({ name: lower, value: entry.value });
				}
			}
		}
	} else if (typeof sourceEl.getAttribute === 'function') {
		const styleVal = sourceEl.getAttribute('style');
		if (styleVal) explicitStyle = styleVal;
		for (const attr of IFRAME_COPIED_ATTRS) {
			const val = sourceEl.getAttribute(attr);
			if (val !== null) {
				targetEl.setAttribute(attr, val);
				if (
					attr === 'width' ||
					attr === 'height' ||
					attr === 'frameborder' ||
					attr === 'scrolling'
				) {
					deferredPresentation.push({ name: attr, value: val });
				}
			}
		}
	}

	if (explicitStyle) {
		targetEl.setAttribute('style', explicitStyle);
	}

	for (const item of deferredPresentation) {
		syncIframePresentationAttribute(
			targetEl,
			item.name,
			item.value,
			explicitStyle,
		);
	}
}

export function isWidgetBridgeEnvelope(
	value: unknown,
): value is WidgetBridgeEnvelope {
	if (!value || typeof value !== 'object') return false;
	const rec = value as Record<string, unknown>;
	const kind = rec.kind ?? rec.type;
	return (
		kind === WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE ||
		kind === WIDGET_BRIDGE_KIND.PORT_MESSAGE ||
		kind === WIDGET_BRIDGE_KIND.PORT_CLOSE
	);
}

/**
 * Bidirectional `postMessage` + `MessageChannel`/`MessagePort` relay between
 * a parent worker and its virtualized child iframe workers.
 *
 * Works identically across real Web Workers and in-process runtimes because
 * transferred `VirtualMessagePort` instances are bridged via structured wire
 * envelopes (`WIDGET_PORT_MESSAGE` / `WIDGET_PORT_CLOSE`).
 */
export class WidgetPostMessageRelay {
	private readonly ownerId: string;
	private readonly sendEnvelope: (envelope: WidgetBridgeEnvelope) => void;
	private readonly portsById = new Map<string, BridgedPortRecord>();
	private portSeq = 0;
	private disposed = false;

	constructor(options: WidgetPostMessageRelayOptions) {
		this.ownerId = options.ownerId;
		this.sendEnvelope = options.sendEnvelope;
	}

	get activePortCount(): number {
		return this.portsById.size;
	}

	sendFramePostMessage(params: {
		direction: WidgetBridgeDirection;
		nodeId: number;
		targetNodeId?: number;
		targetFrameName?: string;
		message: unknown;
		sourceOrigin: string;
		targetOriginOrOptions?:
			string | { targetOrigin?: string; transfer?: readonly unknown[] };
		transfer?: readonly unknown[];
	}): void {
		if (this.disposed) return;
		const parsed = parsePostMessageArgs(
			params.targetOriginOrOptions,
			params.transfer,
		);
		const peerKey =
			params.direction === 'sibling-to-sibling'
				? `sibling:${params.targetNodeId ?? params.targetFrameName ?? params.nodeId}`
				: `${params.direction}:${params.nodeId}`;
		const deferredStarts: Array<() => void> = [];
		const portIds = this.registerOutboundPorts(
			parsed.transfer,
			peerKey,
			params.direction,
			params.nodeId,
			params.targetNodeId,
			params.targetFrameName,
			deferredStarts,
		);
		const cloned = safeCloneWidgetPayload(params.message);
		try {
			const env: Record<string, unknown> = {
				kind: WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE,
				type: WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE,
				direction: params.direction,
				nodeId: params.nodeId,
				data: cloned,
				sourceOrigin: params.sourceOrigin,
				targetOrigin: parsed.targetOrigin,
				portIds,
			};
			if (params.targetNodeId !== undefined) {
				env.targetNodeId = params.targetNodeId;
			}
			if (params.targetFrameName !== undefined) {
				env.targetFrameName = params.targetFrameName;
			}
			this.sendEnvelope(
				env as unknown as Parameters<typeof this.sendEnvelope>[0],
			);
		} catch (err) {
			this.detachPortIds(portIds, false);
			throw err;
		}
		for (let i = 0; i < deferredStarts.length; i++) {
			deferredStarts[i]();
		}
	}

	/**
	 * Materializes local `VirtualMessagePort`s for an incoming
	 * `WIDGET_FRAME_POST_MESSAGE` envelope. The returned array is passed as
	 * `event.ports` to the receiving window's `'message'` listeners.
	 */
	receiveFramePostMessage(
		envelope: WidgetFramePostMessageEnvelope,
		receiverOrigin: string,
	): {
		readonly deliver: boolean;
		readonly data: unknown;
		readonly origin: string;
		readonly ports: readonly VirtualMessagePort[];
	} {
		if (this.disposed) {
			return { deliver: false, data: undefined, origin: '', ports: [] };
		}
		if (
			!matchesTargetOrigin(
				envelope.targetOrigin,
				envelope.sourceOrigin,
				receiverOrigin,
			)
		) {
			return { deliver: false, data: undefined, origin: '', ports: [] };
		}
		const isSibling = envelope.direction === 'sibling-to-sibling';
		const replyDirection: WidgetBridgeDirection = isSibling
			? 'sibling-to-sibling'
			: envelope.direction === 'parent-to-child'
				? 'child-to-parent'
				: 'parent-to-child';
		const replyTargetNodeId = isSibling ? envelope.nodeId : undefined;
		const peerKey = isSibling
			? `sibling:${envelope.nodeId}`
			: `${replyDirection}:${envelope.nodeId}`;
		const ports = this.materializeInboundPorts(
			envelope.portIds,
			peerKey,
			replyDirection,
			envelope.nodeId,
			replyTargetNodeId,
			undefined,
		);
		return {
			deliver: true,
			data: safeCloneWidgetPayload(envelope.data),
			origin: envelope.sourceOrigin,
			ports,
		};
	}

	handlePortEnvelope(
		envelope: WidgetPortMessageEnvelope | WidgetPortCloseEnvelope,
	): boolean {
		if (this.disposed) return false;
		const rec = this.portsById.get(envelope.portId);
		if (!rec || rec.closed) return false;

		if (envelope.kind === WIDGET_BRIDGE_KIND.PORT_CLOSE) {
			this.closeBridgedPort(rec, false);
			return true;
		}

		const nestedPorts = this.materializeInboundPorts(
			envelope.portIds,
			rec.peerKey,
			rec.direction,
			rec.nodeId,
			rec.targetNodeId,
			rec.targetFrameName,
		);
		const cloned = safeCloneWidgetPayload(envelope.data);
		try {
			if (nestedPorts.length > 0) {
				rec.port.postMessage(cloned, nestedPorts);
			} else {
				rec.port.postMessage(cloned);
			}
		} catch (err) {
			this.detachPortIds(envelope.portIds, true);
			throw err;
		}
		return true;
	}

	disposePeer(direction: WidgetBridgeDirection, nodeId: number): void {
		if (this.portsById.size === 0) return;
		const peerKey = `${direction}:${nodeId}`;
		for (const rec of this.portsById.values()) {
			if (rec.peerKey === peerKey) {
				this.closeBridgedPort(rec, false);
			}
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.portsById.size > 0) {
			for (const rec of this.portsById.values()) {
				this.closeBridgedPort(rec, false);
			}
			this.portsById.clear();
		}
	}

	private registerOutboundPorts(
		transfer: readonly unknown[],
		peerKey: string,
		direction: WidgetBridgeDirection,
		nodeId: number,
		targetNodeId?: number,
		targetFrameName?: string,
		deferredStarts?: Array<() => void>,
	): string[] {
		if (!transfer || transfer.length === 0) return [];
		const portIds: string[] = [];
		for (let i = 0; i < transfer.length; i++) {
			const item = transfer[i];
			if (!isWidgetPortLike(item)) continue;
			const portId = `${this.ownerId}:p:${++this.portSeq}`;
			this.attachBridgedPort(
				portId,
				item,
				peerKey,
				direction,
				nodeId,
				targetNodeId,
				targetFrameName,
				deferredStarts,
			);
			portIds.push(portId);
		}
		return portIds;
	}

	private materializeInboundPorts(
		portIds: readonly string[] | undefined,
		peerKey: string,
		replyDirection: WidgetBridgeDirection,
		nodeId: number,
		targetNodeId?: number,
		targetFrameName?: string,
	): VirtualMessagePort[] {
		if (!Array.isArray(portIds) || portIds.length === 0) return [];
		const exposed: VirtualMessagePort[] = [];
		for (let i = 0; i < portIds.length; i++) {
			const portId = portIds[i];
			if (typeof portId !== 'string' || !portId) continue;
			const { port1: guestPort, port2: internalBridgePort } =
				createVirtualMessageChannel();
			this.attachBridgedPort(
				portId,
				internalBridgePort,
				peerKey,
				replyDirection,
				nodeId,
				targetNodeId,
				targetFrameName,
			);
			exposed.push(guestPort);
		}
		return exposed;
	}

	private attachBridgedPort(
		portId: string,
		port: WidgetPortLike,
		peerKey: string,
		direction: WidgetBridgeDirection,
		nodeId: number,
		targetNodeId?: number,
		targetFrameName?: string,
		deferredStarts?: Array<() => void>,
	): void {
		const onMessage = (ev: {
			data?: unknown;
			ports?: readonly unknown[];
		}): void => {
			const rec = this.portsById.get(portId);
			if (this.disposed || !rec || rec.closed) return;
			const nestedStarts: Array<() => void> = [];
			const nestedPortIds = this.registerOutboundPorts(
				Array.isArray(ev?.ports) ? ev.ports : [],
				peerKey,
				direction,
				nodeId,
				targetNodeId,
				targetFrameName,
				nestedStarts,
			);
			try {
				const env = {
					kind: WIDGET_BRIDGE_KIND.PORT_MESSAGE,
					type: WIDGET_BRIDGE_KIND.PORT_MESSAGE,
					direction,
					nodeId,
				} as {
					-readonly [
						K in keyof WidgetPortMessageEnvelope
					]: WidgetPortMessageEnvelope[K];
				};
				if (targetNodeId !== undefined) env.targetNodeId = targetNodeId;
				if (targetFrameName !== undefined)
					env.targetFrameName = targetFrameName;
				env.portId = portId;
				env.data = safeCloneWidgetPayload(ev?.data);
				env.portIds = nestedPortIds;
				this.sendEnvelope(env);
			} catch (err) {
				this.detachPortIds(nestedPortIds, false);
				throw err;
			}
			for (let i = 0; i < nestedStarts.length; i++) {
				nestedStarts[i]();
			}
		};

		const usedAddEventListener = typeof port.addEventListener === 'function';
		// Register the bridged port before attaching the listener and calling
		// port.start(): VirtualMessagePort.start() flushes queued messages
		// synchronously, and onMessage drops events when portsById lacks the record.
		const record = {
			portId,
			peerKey,
			direction,
			nodeId,
		} as {
			-readonly [K in keyof BridgedPortRecord]: BridgedPortRecord[K];
		};
		if (targetNodeId !== undefined) record.targetNodeId = targetNodeId;
		if (targetFrameName !== undefined) record.targetFrameName = targetFrameName;
		record.port = port;
		record.onMessage = onMessage;
		record.usedAddEventListener = usedAddEventListener;
		record.closed = false;
		this.portsById.set(portId, record);

		if (usedAddEventListener) {
			port.addEventListener!('message', onMessage);
		} else {
			port.onmessage = onMessage;
		}
		if (deferredStarts) {
			deferredStarts.push(() => {
				if (!this.disposed && !record.closed) {
					port.start?.();
				}
			});
		} else {
			port.start?.();
		}
	}

	private detachPortIds(
		portIds: readonly string[] | undefined,
		closeUnderlying: boolean,
	): void {
		if (!Array.isArray(portIds)) return;
		for (let i = 0; i < portIds.length; i++) {
			const rec = this.portsById.get(portIds[i]);
			if (rec) this.closeBridgedPort(rec, false, closeUnderlying);
		}
	}

	private closeBridgedPort(
		rec: BridgedPortRecord,
		notifyRemote: boolean,
		closeUnderlying = true,
	): void {
		if (rec.closed) return;
		rec.closed = true;
		this.portsById.delete(rec.portId);
		try {
			if (
				rec.usedAddEventListener &&
				typeof rec.port.removeEventListener === 'function'
			) {
				rec.port.removeEventListener('message', rec.onMessage);
			} else if (rec.port.onmessage === rec.onMessage) {
				rec.port.onmessage = null;
			}
			if (closeUnderlying) {
				rec.port.close?.();
			}
		} catch {
			// Ignore already-closed port errors.
		}
		if (notifyRemote && !this.disposed) {
			const env: Record<string, unknown> = {
				kind: WIDGET_BRIDGE_KIND.PORT_CLOSE,
				type: WIDGET_BRIDGE_KIND.PORT_CLOSE,
				direction: rec.direction,
				nodeId: rec.nodeId,
				portId: rec.portId,
			};
			if (rec.targetNodeId !== undefined) env.targetNodeId = rec.targetNodeId;
			if (rec.targetFrameName !== undefined) {
				env.targetFrameName = rec.targetFrameName;
			}
			this.sendEnvelope(
				env as unknown as Parameters<typeof this.sendEnvelope>[0],
			);
		}
	}
}
