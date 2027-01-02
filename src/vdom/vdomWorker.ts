// Dedicated Web Worker runtime for Stomp VirtualDOM tabs and nested frames.
// Instantiates an isolated StompRealm, VirtualDocument, ScopedStyleEngine, and
// MutationRing producer; virtualizes <iframe> tags into CHILD_FRAME_* wire
// messages for nested closed ShadowRoot viewports; and communicates over the
// zero-JSON LZ4-compressed binary WireProtocol with zero-copy ArrayBuffer
// transfers. Importing this module is side-effect-free outside
// DedicatedWorkerGlobalScope.

import { fnv1a64UrlHash } from '../edgeBundleHash';
import type { StateHydratePayload } from '../edgeBundleWire';
import {
	hydratePersistentLowerCache,
	initCompartmentLowererWasm,
	isCompartmentLowererWasmReady,
	lowerCompartmentScript,
} from '../realm/compartmentLowerer';
import type { MembraneDebugEvent } from '../realm/membrane';
import { StompRealm } from '../realm/StompRealm';
import {
	fastCanonicalHost,
	fastCanonicalOrigin,
	fastHttpStripHash,
} from '../urlShape';
import {
	buildSsrNodeMap,
	installHeapSuspendRuntime,
	liftScopesForSuspend,
	resumeHeap,
	stampSsrNodeIds,
	suspendHeap,
	type ResumeHeapResult,
	type SerializedHeapSnapshot,
} from './HeapSuspend';
import { initJs2Wasm } from './js2wasmLoader';
import {
	VirtualFocusEvent,
	VirtualInputEvent,
	VirtualKeyboardEvent,
	VirtualMouseEvent,
	VirtualPointerEvent,
	VirtualSubmitEvent,
	VirtualUIEvent,
	VirtualWheelEvent,
} from './mdnEvents';
import { setDocumentDialogModalHook } from './mdnHtmlElements';
import {
	LayoutGeometryCache,
	MUTATION_OP,
	MutationRing,
	type MutationCommand,
} from './MutationRing';
import { markNative } from './nativeSpoof';
import {
	evaluateMediaQuery as evaluateCssMediaQuery,
	ScopedStyleEngine,
	type MediaQueryEnv,
} from './ScopedCSS';
import { initScopedCssWasm } from './scopedCssWasm';
import { initVdomCoreWasm } from './vdomCoreWasm';
import type { ForwardedViewportEvent } from './ViewportHost';
import {
	markVirtualEventTrusted,
	serializeChildren,
	serializeNode,
	setDocumentPopoverHook,
	setDocumentReconnectHooks,
	VirtualCustomEvent,
	VirtualDocument,
	VirtualElement,
	VirtualEvent,
	VirtualEventTarget,
	VirtualNode,
	VirtualShadowRoot,
	VirtualToggleEvent,
	type DocumentMutationEvent,
	type VirtualGeometryMetrics,
} from './VirtualDOM';
import {
	decodeWireFrame,
	isWireFrame,
	sendWireFrame,
	SYNC_DIALOG_HEADER_BYTES,
	SYNC_DIALOG_IDX_RESULT_LEN,
	SYNC_DIALOG_IDX_STATE,
	SYNC_DIALOG_STATE,
	SYNC_LAYOUT_HEADER_BYTES,
	SYNC_LAYOUT_IDX_LEN,
	SYNC_LAYOUT_IDX_STATE,
	SYNC_LAYOUT_STATE,
	WIRE_HEADER_BYTES,
	WIRE_OP,
	type WireEncodeOptions,
	type WireMessageTarget,
	type WireOpcode,
} from './WireProtocol';
import {
	bindWorkerDomToRealm,
	BridgeAnimationEvent,
	BridgeClipboardEvent,
	BridgeDataTransfer,
	BridgeDragEvent,
	BridgeTransitionEvent,
	type HostScreenMetadata,
	type WorkerBinaryFetchFn,
	type WorkerBinaryFetchResult,
	type WorkerDialogHandler,
	type WorkerDialogRequest,
	type WorkerDomBridgeHandle,
	type WorkerNavigateInfo,
	type WorkerOpenRequest,
	type WorkerWebSocketBridge,
} from './WorkerDomBridge';
import {
	reemitMediaHostState,
	type WorkerMediaBridge,
} from './WorkerGraphicsMediaApis';
import {
	isWidgetBridgeEnvelope,
	isWidgetPortLike,
	type WidgetPortLike,
	matchesTargetOrigin,
	parsePostMessageArgs,
	safeCloneWidgetPayload,
	WIDGET_BRIDGE_KIND,
	WidgetPostMessageRelay,
} from './workerWidgetBridge';

const SYNTAX_ERR_RE = /SyntaxError|Unexpected/i;
const TIMEOUT_RE = /Script execution timed out/i;
const ESM_ERR_RE =
	/Cannot use import statement outside a module|Unexpected token 'export'/i;

function isHttpOrHttpsUrl(s: string): boolean {
	const len = s.length;
	if (len < 7) return false;
	if (
		(s.charCodeAt(0) | 32) !== 104 ||
		(s.charCodeAt(1) | 32) !== 116 ||
		(s.charCodeAt(2) | 32) !== 116 ||
		(s.charCodeAt(3) | 32) !== 112
	) {
		return false;
	}
	const c4 = s.charCodeAt(4);
	if (c4 === 58) {
		return s.charCodeAt(5) === 47 && s.charCodeAt(6) === 47;
	}
	return (
		len >= 8 &&
		(c4 | 32) === 115 &&
		s.charCodeAt(5) === 58 &&
		s.charCodeAt(6) === 47 &&
		s.charCodeAt(7) === 47
	);
}

function isAdTrackerDomain(host: string): boolean {
	switch (host) {
		case 'doubleclick.net':
		case 'googlesyndication.com':
		case 'googleadservices.com':
		case 'cookielaw.org':
		case 'onetrust.com':
		case 'btloader.com':
		case 'amazon-adsystem.com':
		case 'adnxs.com':
		case 'pubmatic.com':
		case 'rubiconproject.com':
		case 'openx.net':
		case 'id5-sync.com':
		case 'ad.gt':
			return true;
		default:
			return false;
	}
}

function toStringArray(arr: readonly unknown[]): string[] {
	const n = arr.length;
	if (n === 0) return [];
	const out: string[] = new Array(n);
	for (let i = 0; i < n; i++) {
		const v = arr[i];
		out[i] = typeof v === 'string' ? v : String(v);
	}
	return out;
}

function clonePureJson(value: unknown): unknown {
	if (value === null || typeof value !== 'object') return value;
	if (Array.isArray(value)) {
		const len = value.length;
		const out = new Array(len);
		for (let i = 0; i < len; i++) {
			out[i] = clonePureJson(value[i]);
		}
		return out;
	}
	const rec = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const k in rec) {
		if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
		const v = rec[k];
		if (v === undefined) continue;
		if (k === '__proto__') {
			Object.defineProperty(out, k, {
				value: clonePureJson(v),
				enumerable: true,
				configurable: true,
				writable: true,
			});
		} else {
			out[k] = clonePureJson(v);
		}
	}
	return out;
}
const EMPTY_BYTES = new Uint8Array(0);

function encodeWorkerAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len === 0) return EMPTY_BYTES;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return getWorkerTextEncoder().encode(text);
			out[i] = c;
		}
		return out;
	}
	return getWorkerTextEncoder().encode(text);
}

export interface MessagePortLike extends WireMessageTarget {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	onmessage: ((event: { data: unknown }) => void) | null;
	start?: () => void;
	close?: () => void;
}

export interface VdomWorkerInitMessage {
	type: 'INIT';
	tabId: string;
	url?: string;
	instanceId?: string;
	sharedBuffer?: SharedArrayBuffer;
	dialogBuffer?: SharedArrayBuffer;
	syncLayoutBuffer?: SharedArrayBuffer;
	html?: string;
	origin?: string;
	initialCookies?: string;
	initialLocalStorage?: Record<string, string>;
	hasOpener?: boolean;
	userAgent?: string;
	language?: string;
	languages?: readonly string[];
	platform?: string;
	hardwareConcurrency?: number;
	deviceMemory?: number;
	maxTouchPoints?: number;
	devicePixelRatio?: number;
	screen?: HostScreenMetadata;
	hostMseCodecs?: Record<string, boolean>;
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
	isChildFrame?: boolean;
	parentOrigin?: string;
	childFrameNodeId?: number;
	frameBridge?: string;
	windowName?: string;
	referrer?: string;
	ancestorOrigins?: readonly string[];
	siblingFrames?: readonly { nodeId: number; name: string; origin: string }[];
}

export interface VdomWorkerSyncDialogInitMessage {
	type: 'SYNC_DIALOG_INIT';
	tabId?: string;
	dialogBuffer?: SharedArrayBuffer;
	syncLayoutBuffer?: SharedArrayBuffer;
}

export interface VdomWorkerSyncLayoutInitMessage {
	type: 'SYNC_LAYOUT_INIT';
	tabId?: string;
	syncLayoutBuffer?: SharedArrayBuffer;
}

export interface VdomWorkerWasmModulesMessage {
	type: 'STOMP_WASM_MODULES';
	tabId?: string;
	lowerer?: WebAssembly.Module;
	scopedCss?: WebAssembly.Module;
	vdomCore?: WebAssembly.Module;
	js2wasm?: WebAssembly.Module | Uint8Array;
}

export interface VdomWorkerLoadHtmlMessage {
	type: 'LOAD_HTML';
	url?: string;
	html: string;
	initialCookies?: string;
	initialLocalStorage?: Record<string, string>;
	ssrState?: StateHydratePayload;
	offloadedFromRemote?: boolean;
	rafIdleReturnMs?: number;
	rafMinHoldMs?: number;
}

export interface VdomWorkerEvalMessage {
	type: 'EVAL';
	code: string;
	requestId: string | number;
}

export interface VdomWorkerEventMessage {
	type: 'EVENT';
	event?: ForwardedViewportEvent & Record<string, unknown>;
	nodeId?: number;
	eventType?: string;
	bubbles?: boolean;
	cancelable?: boolean;
	composed?: boolean;
	value?: string;
	checked?: boolean;
	key?: string;
	code?: string;
	keyCode?: number;
	charCode?: number;
	button?: number;
	buttons?: number;
	clientX?: number;
	clientY?: number;
	screenX?: number;
	screenY?: number;
	pageX?: number;
	pageY?: number;
	ctrlKey?: boolean;
	shiftKey?: boolean;
	altKey?: boolean;
	metaKey?: boolean;
	repeat?: boolean;
	data?: string | null;
	inputType?: string;
	deltaX?: number;
	deltaY?: number;
	deltaZ?: number;
	deltaMode?: number;
	which?: number;
	detail?: number;
	movementX?: number;
	movementY?: number;
	pointerLockNodeId?: number | null;
	fullscreenNodeId?: number | null;
}

export interface VdomWorkerCanvasTransferMessage {
	type?: 'CANVAS_TRANSFER';
	opcode?: WireOpcode;
	nodeId: number;
	offscreen: OffscreenCanvas;
}

export interface VdomWorkerLayoutSyncMessage {
	type: 'LAYOUT_SYNC';
	entries: Array<{
		nodeId: number;
		x: number;
		y: number;
		width: number;
		height: number;
		scrollTop?: number;
		scrollLeft?: number;
	}>;
}

export interface VdomWorkerPortConnectMessage {
	type: 'PORT_CONNECT';
	port?: MessagePortLike;
	peerId?: string;
	peerOrigin?: string;
	targetOrigin?: string;
}

export interface VdomWorkerMediaEnvUpdateMessage {
	type: 'MEDIA_ENV_UPDATE';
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
	width?: number;
	height?: number;
	dpr?: number;
	devicePixelRatio?: number;
}

export interface VdomWorkerDisposeMessage {
	type: 'DISPOSE';
}

export type VdomWorkerInboundMessage =
	| VdomWorkerInitMessage
	| VdomWorkerSyncDialogInitMessage
	| VdomWorkerSyncLayoutInitMessage
	| VdomWorkerWasmModulesMessage
	| VdomWorkerLoadHtmlMessage
	| VdomWorkerEvalMessage
	| VdomWorkerEventMessage
	| VdomWorkerLayoutSyncMessage
	| VdomWorkerPortConnectMessage
	| VdomWorkerCanvasTransferMessage
	| VdomWorkerMediaEnvUpdateMessage
	| VdomWorkerDisposeMessage;

export interface VdomPeerPayload {
	type?: 'STOMP_PEER_MSG';
	sourceTabId: string;
	sourceOrigin: string;
	targetOrigin: string;
	data: unknown;
}

export type VdomWorkerPostFn = (
	message: unknown,
	transfer?: Transferable[],
) => void;

export interface VdomResourceRequestInit {
	kind?: 'script' | 'stylesheet' | 'fetch';
	method?: string;
	headers?: Record<string, string>;
	body?: string;
}

export type VdomResourceLoader = (
	url: string,
	init?: VdomResourceRequestInit,
) => Promise<string>;

export type VdomBinaryResourceLoader = WorkerBinaryFetchFn;

export interface VdomWorkerRuntimeOptions {
	/** Use binary LZ4 WireProtocol for all egress frames (default `true`). */
	useWireProtocol?: boolean;
	/** Subresource loader for external `<script src>`, `<link rel="stylesheet">`, and guest `fetch()`. */
	fetchResource?: VdomResourceLoader;
	/** Binary subresource loader preserving raw bytes, status, and headers for guest `fetch()`. */
	fetchBinaryResource?: VdomBinaryResourceLoader;
	/** Allow falling back to `WIRE_OP.CUSTOM` (`FETCH_RESOURCE` / `FETCH_BINARY_RESOURCE`) round-trips when loaders are omitted. */
	useWireFetch?: boolean;
	/** Synchronous dialog handler used in-process or when SharedArrayBuffer is unavailable. */
	onSyncDialog?: WorkerDialogHandler;
	/** Optional per-evaluation V8 timeout (ms) for bounded server-side SSR execution. */
	evalTimeoutMs?: number;
	/** Enable AST scope-lifting + closure table registration for Edge SSR heap suspension. */
	ssrSuspendMode?: boolean;
	/** Optional wall-clock deadline (epoch ms) for cooperative server-side SSR budget enforcement. */
	ssrDeadlineMs?: number;
	/** Called when server-side SSR execution exceeds its CPU/time budget. */
	onSsrBudgetExceeded?: () => void;
	/** Called whenever guest code invokes `requestAnimationFrame`. */
	onGuestRaf?: (tabId: string) => void;
}

function isAsciiOrUnicodeWhitespace(code: number): boolean {
	return (
		code === 0x20 ||
		code === 0x09 ||
		code === 0x0a ||
		code === 0x0d ||
		code === 0x0c ||
		code === 0x0b ||
		code === 0xa0 ||
		code === 0xfeff ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x1680 ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000
	);
}

function hasNonWhitespace(s: string): boolean {
	const len = s.length;
	for (let i = 0; i < len; i++) {
		if (!isAsciiOrUnicodeWhitespace(s.charCodeAt(i))) return true;
	}
	return false;
}

/**
 * Computes the exact same FNV-1a 64-bit hash as
 * `fnv1a64UrlHash(inlineCode.replace(/\r\n/g, '\n').trim())` without allocating
 * intermediate normalized/trimmed copies of multi-MB inline scripts.
 */
function fnv1a64NormalizedInlineHash(inlineCode: string): bigint {
	const len = inlineCode.length;
	let start = 0;
	while (
		start < len &&
		isAsciiOrUnicodeWhitespace(inlineCode.charCodeAt(start))
	) {
		start++;
	}
	let end = len;
	while (
		end > start &&
		isAsciiOrUnicodeWhitespace(inlineCode.charCodeAt(end - 1))
	) {
		end--;
	}
	// Fast path when already trimmed and free of CRLF: delegate directly.
	if (start === 0 && end === len && inlineCode.indexOf('\r\n') === -1) {
		return fnv1a64UrlHash(inlineCode);
	}
	let h0 = 0x2325;
	let h1 = 0x8422;
	let h2 = 0x9ce4;
	let h3 = 0xcbf2;
	for (let i = start; i < end; i++) {
		let code = inlineCode.charCodeAt(i);
		// Normalize `\r\n` -> `\n` by skipping `\r` immediately before `\n`.
		if (code === 13 && i + 1 < end && inlineCode.charCodeAt(i + 1) === 10) {
			continue;
		}
		if (code < 0x80) {
			h0 ^= code;
			const t0 = h0 * 0x01b3;
			const t1 = h1 * 0x01b3 + (t0 >>> 16);
			const t2 = h2 * 0x01b3 + (t1 >>> 16) + ((h0 & 0xff) << 8);
			const t3 = h3 * 0x01b3 + (t2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
			h0 = t0 & 0xffff;
			h1 = t1 & 0xffff;
			h2 = t2 & 0xffff;
			h3 = t3 & 0xffff;
			continue;
		}
		let bLen: number;
		let b0: number;
		let b1: number;
		let b2 = 0;
		let b3 = 0;
		if (code < 0x800) {
			bLen = 2;
			b0 = 0xc0 | (code >> 6);
			b1 = 0x80 | (code & 0x3f);
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < end) {
			const next = inlineCode.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
				i += 1;
				bLen = 4;
				b0 = 0xf0 | (code >> 18);
				b1 = 0x80 | ((code >> 12) & 0x3f);
				b2 = 0x80 | ((code >> 6) & 0x3f);
				b3 = 0x80 | (code & 0x3f);
			} else {
				bLen = 3;
				b0 = 0xef;
				b1 = 0xbf;
				b2 = 0xbd;
			}
		} else if (code >= 0xd800 && code <= 0xdfff) {
			bLen = 3;
			b0 = 0xef;
			b1 = 0xbf;
			b2 = 0xbd;
		} else {
			bLen = 3;
			b0 = 0xe0 | (code >> 12);
			b1 = 0x80 | ((code >> 6) & 0x3f);
			b2 = 0x80 | (code & 0x3f);
		}
		for (let k = 0; k < bLen; k++) {
			h0 ^= k === 0 ? b0 : k === 1 ? b1 : k === 2 ? b2 : b3;
			const t0 = h0 * 0x01b3;
			const t1 = h1 * 0x01b3 + (t0 >>> 16);
			const t2 = h2 * 0x01b3 + (t1 >>> 16) + ((h0 & 0xff) << 8);
			const t3 = h3 * 0x01b3 + (t2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
			h0 = t0 & 0xffff;
			h1 = t1 & 0xffff;
			h2 = t2 & 0xffff;
			h3 = t3 & 0xffff;
		}
	}
	const lo = ((h1 << 16) | h0) >>> 0;
	const hi = ((h3 << 16) | h2) >>> 0;
	return (BigInt(hi) << 32n) | BigInt(lo);
}

/**
 * Deterministic script identity key shared between server-side SSR execution
 * and client-side resumable hydration so already-executed boot scripts are
 * skipped on the client without double execution.
 */
function fastRootRelativeWorkerUrl(
	raw: string,
	base: string | undefined,
): string | null {
	if (!base) return null;
	const len = raw.length;
	if (len === 0 || raw.charCodeAt(0) !== 47) return null;
	if (len > 1 && raw.charCodeAt(1) === 47) return null;
	let prevSlash = true;
	for (let i = 1; i < len; i++) {
		const c = raw.charCodeAt(i);
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 35 ||
			c === 37 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 94 ||
			c === 96 ||
			c === 123 ||
			c === 124 ||
			c === 125
		)
			return null;
		if (c === 46 && prevSlash) return null;
		prevSlash = c === 47;
	}
	const origin = fastCanonicalOrigin(base);
	return origin === null ? null : origin + raw;
}

export function computeSsrScriptKey(
	srcAttr: string,
	inlineCode: string,
	baseUrl: string,
): string {
	const trimmedSrc = srcAttr.trim();
	if (trimmedSrc) {
		const fast = fastRootRelativeWorkerUrl(trimmedSrc, baseUrl);
		if (fast !== null) return `url:${fast}`;
		try {
			const resolved = new URL(trimmedSrc, baseUrl).href;
			return `url:${resolved}`;
		} catch {
			return `url:${trimmedSrc}`;
		}
	}
	return `inline:${fnv1a64NormalizedInlineHash(inlineCode).toString(16)}`;
}

interface PendingResourceFetch {
	resolve: (text: string) => void;
	reject: (error: Error) => void;
}

interface PendingBinaryResourceFetch {
	resolve: (result: WorkerBinaryFetchResult) => void;
	reject: (error: Error) => void;
	cleanupSignal?: () => void;
}

type PreloadedScriptResult = { ok: true; code: string } | { ok: false };

interface PreloadedBlockingScript {
	url: string;
	promise: Promise<PreloadedScriptResult>;
}

interface IframeTrackEntry {
	src: string;
	srcdoc: string;
	name: string;
	emitted: boolean;
}

interface PendingIFramePostMessage {
	message: unknown;
	sourceOrigin: string;
	targetOriginOrOptions?:
		string | { targetOrigin?: string; transfer?: readonly unknown[] };
	transfer?: readonly unknown[];
}

interface PeerPortEntry {
	peerId: string;
	peerOrigin?: string;
	port: MessagePortLike;
}

// eslint-disable-next-line no-control-regex
const ASCII_CTRL_TEST_RE = /[\x00-\x1f\x7f]/;
// eslint-disable-next-line no-control-regex
const ASCII_CTRL_STRIP_RE = /[\x00-\x1f\x7f]+/g;

function stripAsciiControls(raw: string): string {
	return (
		ASCII_CTRL_TEST_RE.test(raw) ? raw.replace(ASCII_CTRL_STRIP_RE, '') : raw
	).trimStart();
}

const GLOBAL_ENV_ASSIGN_RE = /\bGLOBAL_ENV\s*=/;
const CSS_IMPORT_SUPPORTS_RE = /^supports\s*\(/i;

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

function isJsIdent(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	const c0 = s.charCodeAt(0);
	if (!(
		(c0 >= 65 && c0 <= 90) ||
		(c0 >= 97 && c0 <= 122) ||
		c0 === 95 ||
		c0 === 36
	)) {
		return false;
	}
	for (let i = 1; i < len; i++) {
		const c = s.charCodeAt(i);
		if (!(
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 95 ||
			c === 36
		)) {
			return false;
		}
	}
	return true;
}

function isJavascriptUrl(raw: string): boolean {
	if (!raw) return false;
	return startsWithJavascriptScheme(stripAsciiControls(raw));
}

function decodeJavascriptUrlBody(raw: string): string {
	const body = stripAsciiControls(raw).slice('javascript:'.length);
	if (!body.includes('%')) return body;
	try {
		return decodeURIComponent(body);
	} catch {
		return body;
	}
}

function deriveOrigin(url: string, explicitOrigin?: string): string {
	if (explicitOrigin) return explicitOrigin;
	if (!url || url === 'about:blank' || url.indexOf(':') === -1) return 'null';
	const fast = fastCanonicalOrigin(url);
	if (fast !== null) return fast;
	try {
		const parsed = new URL(url);
		if (parsed.origin && parsed.origin !== 'null') {
			return parsed.origin;
		}
	} catch {
		// Fall through to opaque origin.
	}
	return 'null';
}

function toWireTarget(
	target: WireMessageTarget | VdomWorkerPostFn,
): WireMessageTarget {
	if (typeof target === 'function') {
		return {
			postMessage(message: unknown, transfer?: Transferable[]) {
				target(message, transfer);
			},
		};
	}
	return target;
}

function isClassicJsMime(mime: string): boolean {
	switch (mime) {
		case 'text/javascript':
		case 'application/javascript':
		case 'application/ecmascript':
		case 'application/x-ecmascript':
		case 'application/x-javascript':
		case 'text/ecmascript':
		case 'text/javascript1.0':
		case 'text/javascript1.1':
		case 'text/javascript1.2':
		case 'text/javascript1.3':
		case 'text/javascript1.4':
		case 'text/javascript1.5':
		case 'text/jscript':
		case 'text/livescript':
		case 'text/x-ecmascript':
		case 'text/x-javascript':
			return true;
		default:
			return false;
	}
}

function isExecutableScriptType(typeAttr: string | null): boolean {
	if (
		typeAttr === null ||
		typeAttr === '' ||
		typeAttr === 'text/javascript' ||
		typeAttr === 'application/javascript'
	)
		return true;
	if (
		typeAttr === 'module' ||
		typeAttr === 'importmap' ||
		typeAttr === 'application/json' ||
		typeAttr === 'application/ld+json'
	)
		return false;
	const semi = typeAttr.indexOf(';');
	const trimmed = (semi === -1 ? typeAttr : typeAttr.slice(0, semi))
		.trim()
		.toLowerCase();
	if (!trimmed) return true;
	return isClassicJsMime(trimmed);
}

function normalizeSiblingFrames(
	raw: unknown[],
): Array<{ nodeId: number; name: string; origin: string }> {
	const len = raw.length;
	const out = new Array<{ nodeId: number; name: string; origin: string }>(len);
	let count = 0;
	for (let i = 0; i < len; i++) {
		const s = raw[i];
		if (!s || typeof s !== 'object') continue;
		const rec = s as Record<string, unknown>;
		out[count++] = {
			nodeId: Number(rec.nodeId) || 0,
			name: typeof rec.name === 'string' ? rec.name : '',
			origin: typeof rec.origin === 'string' ? rec.origin : '',
		};
	}
	if (count < len) out.length = count;
	return out;
}

function matchScriptTypeEssence(
	typeAttr: string | null,
	expected: string,
): boolean {
	if (typeAttr === null) return false;
	let s = 0;
	let e = typeAttr.length;
	while (s < e && typeAttr.charCodeAt(s) <= 32) s++;
	while (e > s && typeAttr.charCodeAt(e - 1) <= 32) e--;
	if (s === e) return false;
	const semi = typeAttr.indexOf(';', s);
	if (semi !== -1 && semi < e) {
		e = semi;
		while (e > s && typeAttr.charCodeAt(e - 1) <= 32) e--;
	}
	const elen = expected.length;
	if (e - s !== elen) return false;
	for (let i = 0; i < elen; i++) {
		const c = typeAttr.charCodeAt(s + i);
		if (c !== expected.charCodeAt(i) && (c | 32) !== expected.charCodeAt(i))
			return false;
	}
	return true;
}

function isModuleScriptType(typeAttr: string | null): boolean {
	return matchScriptTypeEssence(typeAttr, 'module');
}

function isImportMapScriptType(typeAttr: string | null): boolean {
	return matchScriptTypeEssence(typeAttr, 'importmap');
}

function isAboutBlankOrSrcdoc(url: string): boolean {
	let s = 0;
	let e = url.length;
	while (s < e && url.charCodeAt(s) <= 32) s++;
	while (e > s && url.charCodeAt(e - 1) <= 32) e--;
	const len = e - s;
	if (len !== 11 && len !== 12) return false;
	if (
		(url.charCodeAt(s) | 32) !== 97 ||
		(url.charCodeAt(s + 1) | 32) !== 98 ||
		(url.charCodeAt(s + 2) | 32) !== 111 ||
		(url.charCodeAt(s + 3) | 32) !== 117 ||
		(url.charCodeAt(s + 4) | 32) !== 116 ||
		url.charCodeAt(s + 5) !== 58
	)
		return false;
	if (len === 11) {
		return (
			(url.charCodeAt(s + 6) | 32) === 98 &&
			(url.charCodeAt(s + 7) | 32) === 108 &&
			(url.charCodeAt(s + 8) | 32) === 97 &&
			(url.charCodeAt(s + 9) | 32) === 110 &&
			(url.charCodeAt(s + 10) | 32) === 107
		);
	}
	return (
		(url.charCodeAt(s + 6) | 32) === 115 &&
		(url.charCodeAt(s + 7) | 32) === 114 &&
		(url.charCodeAt(s + 8) | 32) === 99 &&
		(url.charCodeAt(s + 9) | 32) === 100 &&
		(url.charCodeAt(s + 10) | 32) === 111 &&
		(url.charCodeAt(s + 11) | 32) === 99
	);
}

function isRawJsonObjectPayload(code: string): boolean {
	let start = 0;
	let end = code.length - 1;
	if (start <= end && code.charCodeAt(start) === 0xfeff) start++;
	while (start <= end) {
		const c = code.charCodeAt(start);
		if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x0c) {
			break;
		}
		start++;
	}
	while (end >= start) {
		const c = code.charCodeAt(end);
		if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x0c) {
			break;
		}
		end--;
	}
	if (
		end - start < 1 ||
		code.charCodeAt(start) !== 0x7b ||
		code.charCodeAt(end) !== 0x7d
	) {
		return false;
	}
	try {
		const slice =
			start === 0 && end === code.length - 1
				? code
				: code.slice(start, end + 1);
		const parsed = JSON.parse(slice);
		return (
			parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
		);
	} catch {
		return false;
	}
}

interface ImportMapData {
	imports: Record<string, string>;
	scopes: Record<string, Record<string, string>>;
}

interface DeferredScriptEntry {
	el: VirtualElement;
	kind: 'classic' | 'module';
	url: string;
	codePromise: Promise<string>;
}

function isIdentStartCode(c: number): boolean {
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		c === 95 ||
		c === 36 ||
		c > 0x7f
	);
}

function isIdentPartCode(c: number): boolean {
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 36 ||
		c > 0x7f
	);
}

function isIdentStart(ch: string): boolean {
	if (!ch) return false;
	return isIdentStartCode(ch.charCodeAt(0));
}

function isIdentPart(ch: string): boolean {
	if (!ch) return false;
	return isIdentPartCode(ch.charCodeAt(0));
}

function indexOfWindowed(src: string, needle: string, from: number): number {
	const len = src.length;
	if (from >= len) return -1;
	const overlap = needle.length > 1 ? needle.length - 1 : 0;
	let pos = from;
	let step = 256;
	while (pos < len) {
		const end = pos + step < len ? pos + step + overlap : len;
		const idx = src.slice(pos, end).indexOf(needle);
		if (idx !== -1) return pos + idx;
		pos += step;
		step = ESM_SCAN_WINDOW;
	}
	return -1;
}

function skipWsAndComments(src: string, pos: number): number {
	const len = src.length;
	let i = pos;
	while (i < len) {
		const c = src.charCodeAt(i);
		if (c === 32 || c === 9 || c === 13 || c === 10) {
			i++;
		} else if (c === 47 /* '/' */ && i + 1 < len) {
			const c1 = src.charCodeAt(i + 1);
			if (c1 === 47 /* '/' */) {
				const nl = indexOfWindowed(src, '\n', i + 2);
				i = nl === -1 ? len : nl;
			} else if (c1 === 42 /* '*' */) {
				const end = indexOfWindowed(src, '*/', i + 2);
				i = end === -1 ? len : end + 2;
			} else {
				break;
			}
		} else {
			break;
		}
	}
	return i;
}

function readStringLiteralEndInWindow(win: string, startRel: number): number {
	const quote = win[startRel];
	const wlen = win.length;
	let i = startRel + 1;
	while (i < wlen) {
		const qIdx = win.indexOf(quote, i);
		if (qIdx === -1) return -1;
		let bs = 0;
		let j = qIdx - 1;
		while (j >= i && win.charCodeAt(j) === 92) {
			bs++;
			j--;
		}
		if ((bs & 1) === 0) return qIdx + 1;
		i = qIdx + 1;
	}
	return -1;
}

function readStringLiteralEnd(src: string, start: number): number {
	const quote = src[start];
	const len = src.length;
	let pos = start + 1;
	let step = 256;
	let trailingBs = 0;
	while (pos < len) {
		const end = pos + step < len ? pos + step : len;
		const win = src.slice(pos, end);
		const wlen = win.length;
		let rel = 0;
		while (rel < wlen) {
			const qIdx = win.indexOf(quote, rel);
			if (qIdx === -1) break;
			let bs = 0;
			let j = qIdx - 1;
			while (j >= rel && win.charCodeAt(j) === 92) {
				bs++;
				j--;
			}
			if (j < 0) bs += trailingBs;
			if ((bs & 1) === 0) return pos + qIdx + 1;
			rel = qIdx + 1;
			trailingBs = 0;
		}
		let tailBs = 0;
		for (let j = wlen - 1; j >= 0 && win.charCodeAt(j) === 92; j--) {
			tailBs++;
		}
		trailingBs = tailBs === wlen ? trailingBs + tailBs : tailBs;
		pos = end;
		step = ESM_SCAN_WINDOW;
	}
	return len;
}

function isRegexPrecedingKeywordAt(
	src: string,
	start: number,
	len: number,
): boolean {
	if (len < 2 || len > 10) return false;
	const c0 = src.charCodeAt(start);
	switch (len) {
		case 2:
			if (c0 === 105 /* 'i' */)
				return src.charCodeAt(start + 1) === 110; /* in */
			if (c0 === 111 /* 'o' */)
				return src.charCodeAt(start + 1) === 102; /* of */
			if (c0 === 100 /* 'd' */)
				return src.charCodeAt(start + 1) === 111; /* do */
			return false;
		case 3:
			return (
				c0 === 110 /* 'n' */ &&
				src.charCodeAt(start + 1) === 101 &&
				src.charCodeAt(start + 2) === 119 /* new */
			);
		case 4:
			if (c0 === 99 /* 'c' */)
				return (
					src.charCodeAt(start + 1) === 97 &&
					src.charCodeAt(start + 2) === 115 &&
					src.charCodeAt(start + 3) === 101 /* case */
				);
			if (c0 === 118 /* 'v' */)
				return (
					src.charCodeAt(start + 1) === 111 &&
					src.charCodeAt(start + 2) === 105 &&
					src.charCodeAt(start + 3) === 100 /* void */
				);
			if (c0 === 101 /* 'e' */)
				return (
					src.charCodeAt(start + 1) === 108 &&
					src.charCodeAt(start + 2) === 115 &&
					src.charCodeAt(start + 3) === 101 /* else */
				);
			return false;
		case 5:
			if (c0 === 116 /* 't' */)
				return (
					src.charCodeAt(start + 1) === 104 &&
					src.charCodeAt(start + 2) === 114 &&
					src.charCodeAt(start + 3) === 111 &&
					src.charCodeAt(start + 4) === 119 /* throw */
				);
			if (c0 === 121 /* 'y' */)
				return (
					src.charCodeAt(start + 1) === 105 &&
					src.charCodeAt(start + 2) === 101 &&
					src.charCodeAt(start + 3) === 108 &&
					src.charCodeAt(start + 4) === 100 /* yield */
				);
			if (c0 === 97 /* 'a' */)
				return (
					src.charCodeAt(start + 1) === 119 &&
					src.charCodeAt(start + 2) === 97 &&
					src.charCodeAt(start + 3) === 105 &&
					src.charCodeAt(start + 4) === 116 /* await */
				);
			return false;
		case 6:
			if (c0 === 114 /* 'r' */)
				return (
					src.charCodeAt(start + 1) === 101 &&
					src.charCodeAt(start + 2) === 116 &&
					src.charCodeAt(start + 3) === 117 &&
					src.charCodeAt(start + 4) === 114 &&
					src.charCodeAt(start + 5) === 110 /* return */
				);
			if (c0 === 116 /* 't' */)
				return (
					src.charCodeAt(start + 1) === 121 &&
					src.charCodeAt(start + 2) === 112 &&
					src.charCodeAt(start + 3) === 101 &&
					src.charCodeAt(start + 4) === 111 &&
					src.charCodeAt(start + 5) === 102 /* typeof */
				);
			if (c0 === 100 /* 'd' */)
				return (
					src.charCodeAt(start + 1) === 101 &&
					src.charCodeAt(start + 2) === 108 &&
					src.charCodeAt(start + 3) === 101 &&
					src.charCodeAt(start + 4) === 116 &&
					src.charCodeAt(start + 5) === 101 /* delete */
				);
			if (c0 === 101 /* 'e' */)
				return (
					src.charCodeAt(start + 1) === 120 &&
					src.charCodeAt(start + 2) === 112 &&
					src.charCodeAt(start + 3) === 111 &&
					src.charCodeAt(start + 4) === 114 &&
					src.charCodeAt(start + 5) === 116 /* export */
				);
			return false;
		case 7:
			return (
				c0 === 100 /* 'd' */ &&
				src.charCodeAt(start + 1) === 101 &&
				src.charCodeAt(start + 2) === 102 &&
				src.charCodeAt(start + 3) === 97 &&
				src.charCodeAt(start + 4) === 117 &&
				src.charCodeAt(start + 5) === 108 &&
				src.charCodeAt(start + 6) === 116 /* default */
			);
		case 10:
			return (
				c0 === 105 /* 'i' */ &&
				src.charCodeAt(start + 1) === 110 &&
				src.charCodeAt(start + 2) === 115 &&
				src.charCodeAt(start + 3) === 116 &&
				src.charCodeAt(start + 4) === 97 &&
				src.charCodeAt(start + 5) === 110 &&
				src.charCodeAt(start + 6) === 99 &&
				src.charCodeAt(start + 7) === 101 &&
				src.charCodeAt(start + 8) === 111 &&
				src.charCodeAt(start + 9) === 102 /* instanceof */
			);
		default:
			return false;
	}
}

function canPrecedeRegexCode(
	prevNonWsCode: number,
	prevWordIsRegexKw: boolean,
): boolean {
	if (prevNonWsCode === 0 || prevWordIsRegexKw) return true;
	switch (prevNonWsCode) {
		case 40 /* '(' */:
		case 91 /* '[' */:
		case 123 /* '{' */:
		case 58 /* ':' */:
		case 59 /* ';' */:
		case 44 /* ',' */:
		case 63 /* '?' */:
		case 33 /* '!' */:
		case 126 /* '~' */:
		case 43 /* '+' */:
		case 45 /* '-' */:
		case 42 /* '*' */:
		case 37 /* '%' */:
		case 61 /* '=' */:
		case 38 /* '&' */:
		case 124 /* '|' */:
		case 94 /* '^' */:
		case 60 /* '<' */:
		case 62 /* '>' */:
		case 125 /* '}' */:
			return true;
		default:
			return false;
	}
}

function readRegexLiteralEnd(src: string, start: number): number {
	const len = src.length;
	let i = start + 1;
	let inClass = false;
	while (i < len) {
		const c = src.charCodeAt(i);
		if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) {
			return -1;
		}
		if (c === 92 /* '\\' */) {
			i++;
			if (i >= len) return -1;
			const next = src.charCodeAt(i);
			if (next === 10 || next === 13 || next === 0x2028 || next === 0x2029) {
				return -1;
			}
			i++;
			continue;
		}
		if (inClass) {
			if (c === 93 /* ']' */) inClass = false;
		} else {
			if (c === 91 /* '[' */) {
				inClass = true;
			} else if (c === 47 /* '/' */) {
				i++;
				while (i < len && isIdentPartCode(src.charCodeAt(i))) i++;
				return i;
			}
		}
		i++;
	}
	return -1;
}

function readTemplateLiteralEnd(src: string, start: number): number {
	const len = src.length;
	let i = start + 1;
	while (i < len) {
		const c = src.charCodeAt(i);
		if (c === 92 /* '\\' */) {
			i += 2;
			continue;
		}
		if (c === 96 /* '`' */) {
			return i + 1;
		}
		if (
			c === 36 /* '$' */ &&
			i + 1 < len &&
			src.charCodeAt(i + 1) === 123 /* '{' */
		) {
			const exprEnd = findBracedBlockEnd(src, i + 1);
			if (exprEnd === -1) return len;
			i = exprEnd;
			continue;
		}
		i++;
	}
	return len;
}

function findBracedBlockEnd(src: string, openBraceIdx: number): number {
	const len = src.length;
	if (src.charCodeAt(openBraceIdx) !== 123 /* '{' */) return -1;
	let i = openBraceIdx + 1;
	let depth = 1;
	let prevNonWsCode = 123; /* '{' */
	let prevWordIsRegexKw = false;
	while (i < len) {
		const c = src.charCodeAt(i);
		if (c === 47 /* '/' */) {
			const c1 = i + 1 < len ? src.charCodeAt(i + 1) : 0;
			if (c1 === 47 /* '/' */) {
				const nl = src.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl;
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const end = src.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canPrecedeRegexCode(prevNonWsCode, prevWordIsRegexKw)) {
				const reEnd = readRegexLiteralEnd(src, i);
				if (reEnd !== -1) {
					i = reEnd;
					prevNonWsCode = 47;
					prevWordIsRegexKw = false;
					continue;
				}
			}
			prevNonWsCode = 47;
			prevWordIsRegexKw = false;
			i++;
			continue;
		}
		if (c === 39 /* "'" */ || c === 34 /* '"' */) {
			i = readStringLiteralEnd(src, i);
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
			continue;
		}
		if (c === 96 /* '`' */) {
			i = readTemplateLiteralEnd(src, i);
			prevNonWsCode = 96;
			prevWordIsRegexKw = false;
			continue;
		}
		if (isIdentStartCode(c)) {
			const start = i;
			i++;
			while (i < len && isIdentPartCode(src.charCodeAt(i))) i++;
			prevWordIsRegexKw = isRegexPrecedingKeywordAt(src, start, i - start);
			prevNonWsCode = src.charCodeAt(i - 1);
			continue;
		}
		if (c === 123 /* '{' */) {
			depth++;
		} else if (c === 125 /* '}' */) {
			depth--;
			if (depth === 0) return i + 1;
		}
		if (c !== 32 && c !== 9 && c !== 13 && c !== 10) {
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
		}
		i++;
	}
	return -1;
}

function findClassBodyOpenBrace(src: string, start: number): number {
	const len = src.length;
	let i = start;
	let paren = 0;
	let bracket = 0;
	let prevNonWsCode = 0;
	let prevWordIsRegexKw = false;
	while (i < len) {
		const c = src.charCodeAt(i);
		if (c === 47 /* '/' */) {
			const c1 = i + 1 < len ? src.charCodeAt(i + 1) : 0;
			if (c1 === 47 /* '/' */) {
				const nl = src.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl;
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const end = src.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canPrecedeRegexCode(prevNonWsCode, prevWordIsRegexKw)) {
				const reEnd = readRegexLiteralEnd(src, i);
				if (reEnd !== -1) {
					i = reEnd;
					prevNonWsCode = 47;
					prevWordIsRegexKw = false;
					continue;
				}
			}
			prevNonWsCode = 47;
			prevWordIsRegexKw = false;
			i++;
			continue;
		}
		if (c === 39 /* "'" */ || c === 34 /* '"' */) {
			i = readStringLiteralEnd(src, i);
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
			continue;
		}
		if (c === 96 /* '`' */) {
			i = readTemplateLiteralEnd(src, i);
			prevNonWsCode = 96;
			prevWordIsRegexKw = false;
			continue;
		}
		if (isIdentStartCode(c)) {
			const wStart = i;
			i++;
			while (i < len && isIdentPartCode(src.charCodeAt(i))) i++;
			prevWordIsRegexKw = isRegexPrecedingKeywordAt(src, wStart, i - wStart);
			prevNonWsCode = src.charCodeAt(i - 1);
			continue;
		}
		if (c === 40 /* '(' */) paren++;
		else if (c === 41 /* ')' */) paren = Math.max(0, paren - 1);
		else if (c === 91 /* '[' */) bracket++;
		else if (c === 93 /* ']' */) bracket = Math.max(0, bracket - 1);
		else if (c === 123 /* '{' */ && paren === 0 && bracket === 0) return i;
		else if (c === 59 /* ';' */ && paren === 0 && bracket === 0) return -1;
		if (c !== 32 && c !== 9 && c !== 13 && c !== 10) {
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
		}
		i++;
	}
	return -1;
}

function findAnonFunctionBodyOpenBrace(src: string, start: number): number {
	const len = src.length;
	let i = start;
	let paren = 0;
	let sawParen = false;
	let prevNonWsCode = 0;
	let prevWordIsRegexKw = false;
	while (i < len) {
		const c = src.charCodeAt(i);
		if (c === 47 /* '/' */) {
			const c1 = i + 1 < len ? src.charCodeAt(i + 1) : 0;
			if (c1 === 47 /* '/' */) {
				const nl = src.indexOf('\n', i + 2);
				i = nl === -1 ? len : nl;
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const end = src.indexOf('*/', i + 2);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canPrecedeRegexCode(prevNonWsCode, prevWordIsRegexKw)) {
				const reEnd = readRegexLiteralEnd(src, i);
				if (reEnd !== -1) {
					i = reEnd;
					prevNonWsCode = 47;
					prevWordIsRegexKw = false;
					continue;
				}
			}
			prevNonWsCode = 47;
			prevWordIsRegexKw = false;
			i++;
			continue;
		}
		if (c === 39 /* "'" */ || c === 34 /* '"' */) {
			i = readStringLiteralEnd(src, i);
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
			continue;
		}
		if (c === 96 /* '`' */) {
			i = readTemplateLiteralEnd(src, i);
			prevNonWsCode = 96;
			prevWordIsRegexKw = false;
			continue;
		}
		if (isIdentStartCode(c)) {
			const wStart = i;
			i++;
			while (i < len && isIdentPartCode(src.charCodeAt(i))) i++;
			prevWordIsRegexKw = isRegexPrecedingKeywordAt(src, wStart, i - wStart);
			prevNonWsCode = src.charCodeAt(i - 1);
			continue;
		}
		if (c === 40 /* '(' */) {
			sawParen = true;
			paren++;
		} else if (c === 41 /* ')' */) {
			paren = Math.max(0, paren - 1);
			if (sawParen && paren === 0) {
				const next = skipWsAndComments(src, i + 1);
				return src.charCodeAt(next) === 123 /* '{' */ ? next : -1;
			}
		}
		if (c !== 32 && c !== 9 && c !== 13 && c !== 10) {
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
		}
		i++;
	}
	return -1;
}

function skipImportAttributes(src: string, pos: number): number {
	const afterSpec = skipWsAndComments(src, pos);
	const kw =
		src.slice(afterSpec, afterSpec + 4) === 'with' &&
		!isIdentPart(src[afterSpec + 4] ?? '')
			? 4
			: src.slice(afterSpec, afterSpec + 6) === 'assert' &&
				  !isIdentPart(src[afterSpec + 6] ?? '')
				? 6
				: 0;
	if (kw === 0) return afterSpec;
	const openBrace = skipWsAndComments(src, afterSpec + kw);
	if (src[openBrace] !== '{') return afterSpec;
	const closeEnd = findBracedBlockEnd(src, openBrace);
	if (closeEnd === -1) return afterSpec;
	return skipWsAndComments(src, closeEnd);
}

function formatPropAccess(obj: string, prop: string): string {
	if (prop[0] === "'" || prop[0] === '"') {
		return `${obj}[${prop}]`;
	}
	return `${obj}.${prop}`;
}

function parseImportExportSpecifiers(
	listText: string,
): Array<{ imported: string; local: string }> {
	const pairs: Array<{ imported: string; local: string }> = [];
	const len = listText.length;
	let i = 0;

	const readAtom = (): string | null => {
		i = skipWsAndComments(listText, i);
		if (i >= len) return null;
		const ch = listText[i];
		if (ch === "'" || ch === '"') {
			const end = readStringLiteralEnd(listText, i);
			const tok = listText.slice(i, end);
			i = end;
			return tok;
		}
		if (isIdentStart(ch)) {
			const start = i;
			i++;
			while (i < len && isIdentPart(listText[i])) i++;
			return listText.slice(start, i);
		}
		return null;
	};

	while (i < len) {
		i = skipWsAndComments(listText, i);
		if (i >= len) break;
		if (listText[i] === ',') {
			i++;
			continue;
		}
		const first = readAtom();
		if (!first) {
			i++;
			continue;
		}
		i = skipWsAndComments(listText, i);
		if (
			listText.slice(i, i + 2) === 'as' &&
			!isIdentPart(listText[i + 2] ?? '')
		) {
			i += 2;
			const second = readAtom();
			if (second) {
				pairs.push({ imported: first, local: second });
			}
		} else {
			pairs.push({ imported: first, local: first });
		}
		i = skipWsAndComments(listText, i);
		if (listText[i] === ',') i++;
	}
	return pairs;
}

function extractBindingNamesFromPattern(pattern: string): string[] {
	const names: string[] = [];
	const trimmed = pattern.trim();
	if (!trimmed) return names;
	if (trimmed[0] === '{' && trimmed[trimmed.length - 1] === '}') {
		const inner = trimmed.slice(1, -1);
		let depth = 0;
		let start = 0;
		for (let i = 0; i <= inner.length; i++) {
			const ch = inner[i];
			if (ch === '{' || ch === '[' || ch === '(') depth++;
			else if (ch === '}' || ch === ']' || ch === ')') depth--;
			else if ((ch === ',' || i === inner.length) && depth === 0) {
				let seg = inner.slice(start, i).trim();
				start = i + 1;
				if (!seg) continue;
				if (seg.startsWith('...')) seg = seg.slice(3).trim();
				const eqIdx = seg.indexOf('=');
				if (eqIdx !== -1) seg = seg.slice(0, eqIdx).trim();
				const colonIdx = seg.indexOf(':');
				if (colonIdx !== -1) {
					names.push(
						...extractBindingNamesFromPattern(seg.slice(colonIdx + 1).trim()),
					);
				} else if (isJsIdent(seg)) {
					names.push(seg);
				}
			}
		}
		return names;
	}
	if (trimmed[0] === '[' && trimmed[trimmed.length - 1] === ']') {
		const inner = trimmed.slice(1, -1);
		let depth = 0;
		let start = 0;
		for (let i = 0; i <= inner.length; i++) {
			const ch = inner[i];
			if (ch === '{' || ch === '[' || ch === '(') depth++;
			else if (ch === '}' || ch === ']' || ch === ')') depth--;
			else if ((ch === ',' || i === inner.length) && depth === 0) {
				let seg = inner.slice(start, i).trim();
				start = i + 1;
				if (!seg) continue;
				if (seg.startsWith('...')) seg = seg.slice(3).trim();
				const eqIdx = seg.indexOf('=');
				if (eqIdx !== -1) seg = seg.slice(0, eqIdx).trim();
				for (const n of extractBindingNamesFromPattern(seg)) {
					names.push(n);
				}
			}
		}
		return names;
	}
	if (isJsIdent(trimmed)) {
		names.push(trimmed);
	}
	return names;
}

export const ESM_SCAN_WINDOW = 4096;

/**
 * Splits a large source string into bounded chunks (<= ESM_SCAN_WINDOW) in a
 * single forward linear pass so engines with a single-slot forward-only
 * UTF-8/UTF-16 cursor never rescan from byte 0 and never copy the full string
 * across O(log N) recursion levels.
 */
export interface EsmChunkedSource {
	readonly len: number;
	readonly chunks: string[];
	readonly starts: number[];
	readonly isSingle: boolean;
}

export function buildChunkedSource(src: string): EsmChunkedSource {
	const len = src.length;
	if (len <= ESM_SCAN_WINDOW) {
		return { len, chunks: [src], starts: [0], isSingle: true };
	}
	const chunks: string[] = [];
	const starts: number[] = [];
	for (let pos = 0; pos < len;) {
		let end = pos + ESM_SCAN_WINDOW;
		if (end >= len) {
			starts.push(pos);
			chunks.push(src.slice(pos, len));
			break;
		}
		// Prefer splitting after a newline or semicolon within a small backward
		// window so chunks stay <= ESM_SCAN_WINDOW and rarely split statements.
		const minEnd = pos + Math.max(1, ESM_SCAN_WINDOW - 128);
		let snapped = false;
		for (let k = end; k > minEnd; k--) {
			const c = src.charCodeAt(k - 1);
			if (c === 10 || c === 59) {
				end = k;
				snapped = true;
				break;
			}
		}
		// Otherwise prefer splitting between tokens so `import`/`export` rarely
		// straddle chunks.
		if (
			!snapped &&
			isIdentPartCode(src.charCodeAt(end)) &&
			isIdentPartCode(src.charCodeAt(end - 1))
		) {
			let snap = end;
			const identMin = pos + Math.max(1, ESM_SCAN_WINDOW - 64);
			while (snap > identMin && isIdentPartCode(src.charCodeAt(snap - 1))) {
				snap--;
			}
			if (snap > identMin) {
				end = snap;
			}
		}
		// Avoid splitting a UTF-16 surrogate pair.
		const mc = src.charCodeAt(end);
		if (mc >= 0xdc00 && mc <= 0xdfff) {
			if (end - 1 > pos) {
				end--;
			} else if (end + 1 < len) {
				end++;
			}
		}
		starts.push(pos);
		chunks.push(src.slice(pos, end));
		pos = end;
	}
	return { len, chunks, starts, isSingle: false };
}

function chunkIndexAt(view: EsmChunkedSource, pos: number, hint = 0): number {
	if (view.isSingle) return 0;
	const starts = view.starts;
	const count = starts.length;
	if (pos <= 0) return 0;
	if (pos >= view.len) return count - 1;
	if (hint >= 0 && hint < count) {
		const s = starts[hint];
		const e = hint + 1 < count ? starts[hint + 1] : view.len;
		if (pos >= s && pos < e) return hint;
		if (hint + 1 < count) {
			const s2 = starts[hint + 1];
			const e2 = hint + 2 < count ? starts[hint + 2] : view.len;
			if (pos >= s2 && pos < e2) return hint + 1;
		}
		if (hint > 0) {
			const s0 = starts[hint - 1];
			if (pos >= s0 && pos < s) return hint - 1;
		}
	}
	let lo = 0;
	let hi = count - 1;
	while (lo < hi) {
		const m = (lo + hi + 1) >>> 1;
		if (starts[m] <= pos) lo = m;
		else hi = m - 1;
	}
	return lo;
}

function viewCharCodeAt(view: EsmChunkedSource, pos: number, hint = 0): number {
	if (pos < 0 || pos >= view.len) return 0;
	const ci = chunkIndexAt(view, pos, hint);
	return view.chunks[ci].charCodeAt(pos - view.starts[ci]);
}

function viewSlice(
	view: EsmChunkedSource,
	start: number,
	end: number,
	hint = 0,
): string {
	const s = start < 0 ? 0 : start;
	const e = end > view.len ? view.len : end;
	if (e <= s) return '';
	if (view.isSingle) return view.chunks[0].slice(s, e);
	const ciStart = chunkIndexAt(view, s, hint);
	const csStart = view.starts[ciStart];
	const chStart = view.chunks[ciStart];
	if (e <= csStart + chStart.length) {
		return chStart.slice(s - csStart, e - csStart);
	}
	let out = chStart.slice(s - csStart);
	let ci = ciStart + 1;
	while (ci < view.chunks.length) {
		const cs = view.starts[ci];
		const ch = view.chunks[ci];
		if (e <= cs + ch.length) {
			out += ch.slice(0, e - cs);
			break;
		}
		out += ch;
		ci++;
	}
	return out;
}

function viewAppendSlice(
	out: string[],
	view: EsmChunkedSource,
	start: number,
	end: number,
	hint = 0,
): void {
	const s = start < 0 ? 0 : start;
	const e = end > view.len ? view.len : end;
	if (e <= s) return;
	if (view.isSingle) {
		out.push(view.chunks[0].slice(s, e));
		return;
	}
	const ciStart = chunkIndexAt(view, s, hint);
	const csStart = view.starts[ciStart];
	const chStart = view.chunks[ciStart];
	if (e <= csStart + chStart.length) {
		out.push(chStart.slice(s - csStart, e - csStart));
		return;
	}
	out.push(chStart.slice(s - csStart));
	let ci = ciStart + 1;
	while (ci < view.chunks.length) {
		const cs = view.starts[ci];
		const ch = view.chunks[ci];
		if (e <= cs + ch.length) {
			out.push(ch.slice(0, e - cs));
			break;
		}
		out.push(ch);
		ci++;
	}
}

function viewIndexOf(
	view: EsmChunkedSource,
	needle: string,
	from: number,
	hint = 0,
): number {
	const len = view.len;
	if (from >= len) return -1;
	const start = from < 0 ? 0 : from;
	if (view.isSingle) return view.chunks[0].indexOf(needle, start);
	const nlen = needle.length;
	const overlap = nlen > 1 ? nlen - 1 : 0;
	let ci = chunkIndexAt(view, start, hint);
	const count = view.chunks.length;
	while (ci < count) {
		const cs = view.starts[ci];
		const ch = view.chunks[ci];
		const rel = start > cs ? start - cs : 0;
		const idx = ch.indexOf(needle, rel);
		if (idx !== -1) return cs + idx;
		if (overlap > 0 && ci + 1 < count) {
			const nextChunk = view.chunks[ci + 1];
			if (nlen === 2) {
				if (
					ch.length > 0 &&
					ch.length - 1 >= rel &&
					nextChunk.length > 0 &&
					ch.charCodeAt(ch.length - 1) === needle.charCodeAt(0) &&
					nextChunk.charCodeAt(0) === needle.charCodeAt(1)
				) {
					return cs + ch.length - 1;
				}
			} else {
				const tailStart = Math.max(rel, ch.length - overlap);
				const bridge =
					ch.slice(tailStart) +
					nextChunk.slice(0, Math.min(overlap, nextChunk.length));
				const bIdx = bridge.indexOf(needle);
				if (bIdx !== -1) return cs + tailStart + bIdx;
			}
		}
		ci++;
	}
	return -1;
}

function viewLastIndexOfInLine(
	view: EsmChunkedSource,
	needle: string,
	fromPos: number,
	hint = 0,
): number {
	if (fromPos < 0) return -1;
	const nlen = needle.length;
	const overlap = nlen > 1 ? nlen - 1 : 0;
	let ci = chunkIndexAt(view, fromPos, hint);
	while (ci >= 0) {
		const cs = view.starts[ci];
		const ch = view.chunks[ci];
		const relEnd = Math.min(ch.length - 1, fromPos - cs);
		if (relEnd >= 0) {
			const idx = ch.lastIndexOf(needle, relEnd);
			if (idx !== -1) return cs + idx;
		}
		if (overlap > 0 && ci > 0) {
			const prevChunk = view.chunks[ci - 1];
			const prevTailStart = Math.max(0, prevChunk.length - overlap);
			const headEnd = Math.min(
				ch.length,
				Math.max(0, fromPos - cs + 1),
				overlap,
			);
			const bridge = prevChunk.slice(prevTailStart) + ch.slice(0, headEnd);
			const bIdx = bridge.lastIndexOf(needle);
			if (bIdx !== -1) return view.starts[ci - 1] + prevTailStart + bIdx;
		}
		ci--;
	}
	return -1;
}

function viewSkipWsAndComments(
	view: EsmChunkedSource,
	pos: number,
	hint = 0,
): number {
	const len = view.len;
	let i = pos;
	let ci = chunkIndexAt(view, i, hint);
	while (i < len) {
		ci = chunkIndexAt(view, i, ci);
		const c = view.chunks[ci].charCodeAt(i - view.starts[ci]);
		if (c === 32 || c === 9 || c === 13 || c === 10) {
			i++;
		} else if (c === 47 /* '/' */ && i + 1 < len) {
			const c1 = viewCharCodeAt(view, i + 1, ci);
			if (c1 === 47 /* '/' */) {
				const nl = viewIndexOf(view, '\n', i + 2, ci);
				i = nl === -1 ? len : nl;
			} else if (c1 === 42 /* '*' */) {
				const end = viewIndexOf(view, '*/', i + 2, ci);
				i = end === -1 ? len : end + 2;
			} else {
				break;
			}
		} else {
			break;
		}
	}
	return i;
}

function viewIsWordAt(
	view: EsmChunkedSource,
	start: number,
	word: string,
	hint = 0,
): boolean {
	const wlen = word.length;
	if (start + wlen > view.len) return false;
	let ci = chunkIndexAt(view, start, hint);
	for (let k = 0; k < wlen; k++) {
		const pos = start + k;
		ci = chunkIndexAt(view, pos, ci);
		if (
			view.chunks[ci].charCodeAt(pos - view.starts[ci]) !== word.charCodeAt(k)
		) {
			return false;
		}
	}
	return true;
}

function viewPrevNonWsIndexBefore(
	view: EsmChunkedSource,
	pos: number,
	hint = 0,
): number {
	let p = pos - 1;
	let ci = p >= 0 ? chunkIndexAt(view, p, hint) : 0;
	while (p >= 0) {
		ci = chunkIndexAt(view, p, ci);
		const c = view.chunks[ci].charCodeAt(p - view.starts[ci]);
		if (c === 32 || c === 9) {
			p--;
			continue;
		}
		if (c === 10 || c === 13) {
			p--;
			const lineStart = viewLastIndexOfInLine(view, '\n', p, ci) + 1;
			let sl = viewIndexOf(view, '//', lineStart, ci);
			while (sl !== -1 && sl <= p) {
				let inQuote = 0;
				let escaped = false;
				let kci = chunkIndexAt(view, lineStart, ci);
				for (let k = lineStart; k < sl; k++) {
					kci = chunkIndexAt(view, k, kci);
					const qc = view.chunks[kci].charCodeAt(k - view.starts[kci]);
					if (escaped) {
						escaped = false;
						continue;
					}
					if (qc === 92 /* '\\' */) {
						escaped = true;
						continue;
					}
					if (inQuote === 0) {
						if (qc === 39 || qc === 34 || qc === 96) inQuote = qc;
					} else if (qc === inQuote) {
						inQuote = 0;
					}
				}
				if (inQuote === 0) {
					p = sl - 1;
					break;
				}
				sl = viewIndexOf(view, '//', sl + 2, ci);
			}
			continue;
		}
		if (
			c === 47 /* '/' */ &&
			p > 0 &&
			viewCharCodeAt(view, p - 1, ci) === 42 /* '*' */
		) {
			const open = viewLastIndexOfInLine(view, '/*', p - 2, ci);
			if (open === -1) return -1;
			p = open - 1;
			continue;
		}
		return p;
	}
	return -1;
}

function viewIsRegexPrecedingKeywordAt(
	view: EsmChunkedSource,
	start: number,
	wlen: number,
	hint = 0,
): boolean {
	if (wlen < 2 || wlen > 10) return false;
	const ci = chunkIndexAt(view, start, hint);
	const cs = view.starts[ci];
	const ch = view.chunks[ci];
	if (start + wlen <= cs + ch.length) {
		return isRegexPrecedingKeywordAt(ch, start - cs, wlen);
	}
	const c0 = ch.charCodeAt(start - cs);
	switch (wlen) {
		case 2:
			return (
				(c0 === 105 && viewIsWordAt(view, start, 'in', ci)) ||
				(c0 === 111 && viewIsWordAt(view, start, 'of', ci)) ||
				(c0 === 100 && viewIsWordAt(view, start, 'do', ci))
			);
		case 3:
			return c0 === 110 && viewIsWordAt(view, start, 'new', ci);
		case 4:
			return (
				(c0 === 99 && viewIsWordAt(view, start, 'case', ci)) ||
				(c0 === 118 && viewIsWordAt(view, start, 'void', ci)) ||
				(c0 === 101 && viewIsWordAt(view, start, 'else', ci))
			);
		case 5:
			return (
				(c0 === 116 && viewIsWordAt(view, start, 'throw', ci)) ||
				(c0 === 121 && viewIsWordAt(view, start, 'yield', ci)) ||
				(c0 === 97 && viewIsWordAt(view, start, 'await', ci))
			);
		case 6:
			return (
				(c0 === 114 && viewIsWordAt(view, start, 'return', ci)) ||
				(c0 === 116 && viewIsWordAt(view, start, 'typeof', ci)) ||
				(c0 === 100 && viewIsWordAt(view, start, 'delete', ci)) ||
				(c0 === 101 && viewIsWordAt(view, start, 'export', ci))
			);
		case 7:
			return c0 === 100 && viewIsWordAt(view, start, 'default', ci);
		case 10:
			return c0 === 105 && viewIsWordAt(view, start, 'instanceof', ci);
		default:
			return false;
	}
}

function viewCanSlashStartRegexAt(
	view: EsmChunkedSource,
	slashIdx: number,
	hint = 0,
): boolean {
	const p = viewPrevNonWsIndexBefore(view, slashIdx, hint);
	if (p < 0) return true;
	const ci = chunkIndexAt(view, p, hint);
	const pc = view.chunks[ci].charCodeAt(p - view.starts[ci]);
	if (isIdentPartCode(pc)) {
		let wStart = p;
		let wci = ci;
		while (wStart > 0) {
			const prev = wStart - 1;
			wci = chunkIndexAt(view, prev, wci);
			if (
				!isIdentPartCode(view.chunks[wci].charCodeAt(prev - view.starts[wci]))
			) {
				break;
			}
			wStart = prev;
		}
		const wlen = p - wStart + 1;
		return viewIsRegexPrecedingKeywordAt(view, wStart, wlen, wci);
	}
	return canPrecedeRegexCode(pc, false);
}

function viewReadStringLiteralEnd(
	view: EsmChunkedSource,
	start: number,
	hint = 0,
): number {
	const len = view.len;
	let ci = chunkIndexAt(view, start, hint);
	const quote =
		view.chunks[ci].charCodeAt(start - view.starts[ci]) === 39 ? "'" : '"';
	let pos = start + 1;
	let trailingBs = 0;
	while (pos < len) {
		ci = chunkIndexAt(view, pos, ci);
		const cs = view.starts[ci];
		const ch = view.chunks[ci];
		const relStart = pos - cs;
		let rel = relStart;
		const wlen = ch.length;
		while (rel < wlen) {
			const qIdx = ch.indexOf(quote, rel);
			if (qIdx === -1) break;
			let bs = 0;
			let j = qIdx - 1;
			while (j >= rel && ch.charCodeAt(j) === 92) {
				bs++;
				j--;
			}
			if (j < 0) bs += trailingBs;
			if ((bs & 1) === 0) return cs + qIdx + 1;
			rel = qIdx + 1;
			trailingBs = 0;
		}
		let tailBs = 0;
		for (let j = wlen - 1; j >= relStart && ch.charCodeAt(j) === 92; j--) {
			tailBs++;
		}
		trailingBs = tailBs === wlen - relStart ? trailingBs + tailBs : tailBs;
		pos = cs + wlen;
	}
	return len;
}

/**
 * Zero-allocation template literal segment scanner: returns `+(pos + 1)` when
 * closing `` ` `` is found, `-(pos + 2)` when entering `${`, or `view.len` at
 * EOF. (`start` is always >= 1, so returned signed positions are never 0.)
 */
function viewScanTemplateLiteralSegmentEnd(
	view: EsmChunkedSource,
	start: number,
	hint = 0,
): number {
	const len = view.len;
	let i = start;
	let ci = i < len ? chunkIndexAt(view, i, hint) : 0;
	while (i < len) {
		ci = chunkIndexAt(view, i, ci);
		const cs = view.starts[ci];
		const ch = view.chunks[ci];
		const relStart = i - cs;
		const nextTick = ch.indexOf('`', relStart);
		let nextExpr = ch.indexOf('${', relStart);
		// Check `${` straddling chunk boundary if not found earlier in this chunk.
		if (
			nextExpr === -1 &&
			ch.length > 0 &&
			ch.charCodeAt(ch.length - 1) === 36 /* '$' */ &&
			ci + 1 < view.chunks.length &&
			view.chunks[ci + 1].charCodeAt(0) === 123 /* '{' */ &&
			ch.length - 1 >= relStart
		) {
			nextExpr = ch.length - 1;
		}
		if (nextTick === -1 && nextExpr === -1) {
			i = cs + ch.length;
			continue;
		}
		const isExpr = nextExpr !== -1 && (nextTick === -1 || nextExpr < nextTick);
		const rel = isExpr ? nextExpr : nextTick;
		const pos = cs + rel;
		let bs = 0;
		let bci = ci;
		while (pos - 1 - bs >= start) {
			const bp = pos - 1 - bs;
			bci = chunkIndexAt(view, bp, bci);
			if (view.chunks[bci].charCodeAt(bp - view.starts[bci]) !== 92) break;
			bs++;
		}
		if ((bs & 1) === 1) {
			i = pos + 1;
			continue;
		}
		return isExpr ? -(pos + 2) : pos + 1;
	}
	return len;
}

function viewScanTemplateLiteralSegment(
	view: EsmChunkedSource,
	start: number,
	hint = 0,
): { end: number; enteredExpr: boolean } {
	const res = viewScanTemplateLiteralSegmentEnd(view, start, hint);
	return res < 0
		? { end: -res, enteredExpr: true }
		: { end: res, enteredExpr: false };
}

function viewReadRegexLiteralEnd(
	view: EsmChunkedSource,
	start: number,
	hint = 0,
): number {
	const len = view.len;
	let i = start + 1;
	if (i >= len) return -1;
	let ci = chunkIndexAt(view, i, hint);
	let ch = view.chunks[ci];
	let cs = view.starts[ci];
	let ce = cs + ch.length;
	let inClass = false;
	while (i < len) {
		if (i >= ce) {
			ci = chunkIndexAt(view, i, ci);
			ch = view.chunks[ci];
			cs = view.starts[ci];
			ce = cs + ch.length;
		}
		const c = ch.charCodeAt(i - cs);
		if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) {
			return -1;
		}
		if (c === 92 /* '\\' */) {
			i++;
			if (i >= len) return -1;
			if (i >= ce) {
				ci = chunkIndexAt(view, i, ci);
				ch = view.chunks[ci];
				cs = view.starts[ci];
				ce = cs + ch.length;
			}
			const next = ch.charCodeAt(i - cs);
			if (next === 10 || next === 13 || next === 0x2028 || next === 0x2029) {
				return -1;
			}
			i++;
			continue;
		}
		if (inClass) {
			if (c === 93 /* ']' */) inClass = false;
		} else {
			if (c === 91 /* '[' */) {
				inClass = true;
			} else if (c === 47 /* '/' */) {
				i++;
				while (i < len) {
					if (i >= ce) {
						ci = chunkIndexAt(view, i, ci);
						ch = view.chunks[ci];
						cs = view.starts[ci];
						ce = cs + ch.length;
					}
					if (!isIdentPartCode(ch.charCodeAt(i - cs))) {
						break;
					}
					i++;
				}
				return i;
			}
		}
		i++;
	}
	return -1;
}

function viewSkipImportAttributes(
	view: EsmChunkedSource,
	pos: number,
	hint = 0,
): number {
	const len = view.len;
	const afterSpec = viewSkipWsAndComments(view, pos, hint);
	const isWith =
		viewIsWordAt(view, afterSpec, 'with', hint) &&
		!isIdentPartCode(viewCharCodeAt(view, afterSpec + 4, hint));
	const isAssert =
		!isWith &&
		viewIsWordAt(view, afterSpec, 'assert', hint) &&
		!isIdentPartCode(viewCharCodeAt(view, afterSpec + 6, hint));
	if (!isWith && !isAssert) return afterSpec;
	const afterKw = viewSkipWsAndComments(
		view,
		afterSpec + (isWith ? 4 : 6),
		hint,
	);
	if (viewCharCodeAt(view, afterKw, hint) !== 123 /* '{' */) return afterSpec;
	let i = afterKw + 1;
	let depth = 1;
	let ci = chunkIndexAt(view, i, hint);
	while (i < len && depth > 0) {
		ci = chunkIndexAt(view, i, ci);
		const c = view.chunks[ci].charCodeAt(i - view.starts[ci]);
		if (c === 39 || c === 34) {
			i = viewReadStringLiteralEnd(view, i, ci);
			continue;
		}
		if (c === 47 /* '/' */) {
			const c1 = viewCharCodeAt(view, i + 1, ci);
			if (c1 === 47) {
				const nl = viewIndexOf(view, '\n', i + 2, ci);
				i = nl === -1 ? len : nl;
				continue;
			}
			if (c1 === 42) {
				const end = viewIndexOf(view, '*/', i + 2, ci);
				i = end === -1 ? len : end + 2;
				continue;
			}
		}
		if (c === 123) depth++;
		else if (c === 125) depth--;
		i++;
	}
	return viewSkipWsAndComments(view, i, ci);
}

function viewFindImportFromClause(
	view: EsmChunkedSource,
	start: number,
	hint = 0,
): { fromStart: number; specLiteral: string; end: number } | null {
	const len = view.len;
	let i = start;
	let brace = 0;
	let ci = i < len ? chunkIndexAt(view, i, hint) : 0;
	while (i < len) {
		ci = chunkIndexAt(view, i, ci);
		const c = view.chunks[ci].charCodeAt(i - view.starts[ci]);
		if (c === 39 || c === 34) {
			i = viewReadStringLiteralEnd(view, i, ci);
			continue;
		}
		if (c === 47 /* '/' */) {
			const c1 = viewCharCodeAt(view, i + 1, ci);
			if (c1 === 47) {
				const nl = viewIndexOf(view, '\n', i + 2, ci);
				i = nl === -1 ? len : nl;
				continue;
			}
			if (c1 === 42) {
				const end = viewIndexOf(view, '*/', i + 2, ci);
				i = end === -1 ? len : end + 2;
				continue;
			}
		}
		if (c === 123 /* '{' */) brace++;
		else if (c === 125 /* '}' */) brace = Math.max(0, brace - 1);
		else if (c === 59 /* ';' */ && brace === 0) return null;
		else if (brace === 0 && isIdentStartCode(c)) {
			const wStart = i;
			i++;
			while (i < len) {
				ci = chunkIndexAt(view, i, ci);
				if (!isIdentPartCode(view.chunks[ci].charCodeAt(i - view.starts[ci]))) {
					break;
				}
				i++;
			}
			if (i - wStart === 4 && viewIsWordAt(view, wStart, 'from', ci)) {
				const specStart = viewSkipWsAndComments(view, i, ci);
				const sc = viewCharCodeAt(view, specStart, ci);
				if (sc === 39 || sc === 34) {
					const specEnd = viewReadStringLiteralEnd(view, specStart, ci);
					let end = viewSkipImportAttributes(view, specEnd, ci);
					if (viewCharCodeAt(view, end, ci) === 59 /* ';' */) end++;
					return {
						fromStart: wStart,
						specLiteral: viewSlice(view, specStart, specEnd, ci),
						end,
					};
				}
			}
			continue;
		}
		i++;
	}
	return null;
}

function viewIsMethodDefinitionParen(
	view: EsmChunkedSource,
	openParenIdx: number,
	hint = 0,
): boolean {
	const len = view.len;
	if (viewCharCodeAt(view, openParenIdx, hint) !== 40 /* '(' */) return false;
	let i = openParenIdx + 1;
	let ci = i < len ? chunkIndexAt(view, i, hint) : 0;
	let depth = 1;
	let braceDepth = 0;
	const templateBraceStack: number[] = [];
	let prevNonWsCode = 40; /* '(' */
	let prevWordIsRegexKw = false;
	while (i < len) {
		ci = chunkIndexAt(view, i, ci);
		const c = view.chunks[ci].charCodeAt(i - view.starts[ci]);
		if (c === 47 /* '/' */) {
			const c1 = viewCharCodeAt(view, i + 1, ci);
			if (c1 === 47 /* '/' */) {
				const nl = viewIndexOf(view, '\n', i + 2, ci);
				i = nl === -1 ? len : nl;
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const end = viewIndexOf(view, '*/', i + 2, ci);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canPrecedeRegexCode(prevNonWsCode, prevWordIsRegexKw)) {
				const reEnd = viewReadRegexLiteralEnd(view, i, ci);
				if (reEnd !== -1) {
					i = reEnd;
					prevNonWsCode = 47;
					prevWordIsRegexKw = false;
					continue;
				}
			}
			prevNonWsCode = 47;
			prevWordIsRegexKw = false;
			i++;
			continue;
		}
		if (c === 39 /* "'" */ || c === 34 /* '"' */) {
			i = viewReadStringLiteralEnd(view, i, ci);
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
			continue;
		}
		if (c === 96 /* '`' */) {
			const seg = viewScanTemplateLiteralSegment(view, i + 1, ci);
			i = seg.end;
			if (seg.enteredExpr) {
				braceDepth++;
				templateBraceStack.push(braceDepth);
				prevNonWsCode = 123; /* '{' */
			} else {
				prevNonWsCode = 96;
			}
			prevWordIsRegexKw = false;
			continue;
		}
		if (isIdentStartCode(c)) {
			const wStart = i;
			i++;
			while (i < len) {
				ci = chunkIndexAt(view, i, ci);
				if (!isIdentPartCode(view.chunks[ci].charCodeAt(i - view.starts[ci]))) {
					break;
				}
				i++;
			}
			const wlen = i - wStart;
			prevWordIsRegexKw = viewIsRegexPrecedingKeywordAt(view, wStart, wlen, ci);
			prevNonWsCode = viewCharCodeAt(view, i - 1, ci);
			continue;
		}
		if (c === 123 /* '{' */) {
			braceDepth++;
		} else if (c === 125 /* '}' */) {
			if (
				templateBraceStack.length > 0 &&
				templateBraceStack[templateBraceStack.length - 1] === braceDepth
			) {
				templateBraceStack.pop();
				braceDepth--;
				const seg = viewScanTemplateLiteralSegment(view, i + 1, ci);
				i = seg.end;
				if (seg.enteredExpr) {
					braceDepth++;
					templateBraceStack.push(braceDepth);
					prevNonWsCode = 123; /* '{' */
				} else {
					prevNonWsCode = 96;
				}
				prevWordIsRegexKw = false;
				continue;
			}
			if (braceDepth > 0) braceDepth--;
		} else if (c === 40 /* '(' */) {
			depth++;
		} else if (c === 41 /* ')' */) {
			depth--;
			if (depth === 0) {
				const afterClose = viewSkipWsAndComments(view, i + 1, ci);
				return viewCharCodeAt(view, afterClose, ci) === 123; /* '{' */
			}
		}
		if (c !== 32 && c !== 9 && c !== 13 && c !== 10) {
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
		}
		i++;
	}
	return false;
}

function viewFindBracedBlockEnd(
	view: EsmChunkedSource,
	openBraceIdx: number,
	hint = 0,
): number {
	const len = view.len;
	let i = openBraceIdx;
	if (i >= len) return -1;
	let ci = chunkIndexAt(view, i, hint);
	let ch = view.chunks[ci];
	let cs = view.starts[ci];
	let ce = cs + ch.length;
	let depth = 0;
	let prevNonWsCode = 0;
	let prevWordIsRegexKw = false;
	while (i < len) {
		if (i < cs || i >= ce) {
			ci = chunkIndexAt(view, i, ci);
			ch = view.chunks[ci];
			cs = view.starts[ci];
			ce = cs + ch.length;
		}
		const c = ch.charCodeAt(i - cs);
		if (c === 47 /* '/' */) {
			const c1 =
				i + 1 < ce
					? ch.charCodeAt(i + 1 - cs)
					: i + 1 < len
						? viewCharCodeAt(view, i + 1, ci)
						: 0;
			if (c1 === 47) {
				const nl = viewIndexOf(view, '\n', i + 2, ci);
				i = nl === -1 ? len : nl;
				continue;
			}
			if (c1 === 42) {
				const end = viewIndexOf(view, '*/', i + 2, ci);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canPrecedeRegexCode(prevNonWsCode, prevWordIsRegexKw)) {
				const reEnd = viewReadRegexLiteralEnd(view, i, ci);
				if (reEnd !== -1) {
					i = reEnd;
					prevNonWsCode = 47;
					prevWordIsRegexKw = false;
					continue;
				}
			}
			prevNonWsCode = 47;
			prevWordIsRegexKw = false;
			i++;
			continue;
		}
		if (c === 39 || c === 34) {
			i = viewReadStringLiteralEnd(view, i, ci);
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
			continue;
		}
		if (c === 96) {
			i = viewReadTemplateLiteralEnd(view, i, ci);
			prevNonWsCode = 96;
			prevWordIsRegexKw = false;
			continue;
		}
		if (isIdentStartCode(c)) {
			const wStart = i;
			let lastIdentCode = c;
			i++;
			while (i < len) {
				if (i >= ce) {
					ci = chunkIndexAt(view, i, ci);
					ch = view.chunks[ci];
					cs = view.starts[ci];
					ce = cs + ch.length;
				}
				const pc = ch.charCodeAt(i - cs);
				if (!isIdentPartCode(pc)) break;
				lastIdentCode = pc;
				i++;
			}
			const wlen = i - wStart;
			prevWordIsRegexKw =
				wlen >= 2 && wlen <= 10
					? wStart >= cs && i <= ce
						? isRegexPrecedingKeywordAt(ch, wStart - cs, wlen)
						: viewIsRegexPrecedingKeywordAt(view, wStart, wlen, ci)
					: false;
			prevNonWsCode = lastIdentCode;
			continue;
		}
		if (c === 123 /* '{' */) {
			depth++;
		} else if (c === 125 /* '}' */) {
			depth--;
			if (depth === 0) return i + 1;
		}
		if (c !== 32 && c !== 9 && c !== 13 && c !== 10) {
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
		}
		i++;
	}
	return -1;
}

function viewReadTemplateLiteralEnd(
	view: EsmChunkedSource,
	start: number,
	hint = 0,
): number {
	const len = view.len;
	let i = start + 1;
	let ci = i < len ? chunkIndexAt(view, i, hint) : 0;
	while (i < len) {
		const segEnd = viewScanTemplateLiteralSegmentEnd(view, i, ci);
		if (segEnd >= 0) return segEnd;
		const exprEnd = viewFindBracedBlockEnd(view, -segEnd - 1, ci);
		if (exprEnd === -1) return len;
		i = exprEnd;
		ci = chunkIndexAt(view, i < len ? i : len - 1, ci);
	}
	return len;
}

function viewFindDeclarationEnd(
	view: EsmChunkedSource,
	start: number,
	hint = 0,
): number {
	const len = view.len;
	let i = start;
	if (i >= len) return len;
	let ci = chunkIndexAt(view, i, hint);
	let ch = view.chunks[ci];
	let cs = view.starts[ci];
	let ce = cs + ch.length;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	let lastNonWsCode = 0;
	let prevWordIsRegexKw = false;
	while (i < len) {
		if (i < cs || i >= ce) {
			ci = chunkIndexAt(view, i, ci);
			ch = view.chunks[ci];
			cs = view.starts[ci];
			ce = cs + ch.length;
		}
		const c = ch.charCodeAt(i - cs);
		if (c === 39 /* "'" */ || c === 34 /* '"' */) {
			i = viewReadStringLiteralEnd(view, i, ci);
			lastNonWsCode = c;
			prevWordIsRegexKw = false;
			continue;
		}
		if (c === 96 /* '`' */) {
			i = viewReadTemplateLiteralEnd(view, i, ci);
			lastNonWsCode = 96;
			prevWordIsRegexKw = false;
			continue;
		}
		if (c === 47 /* '/' */) {
			const c1 =
				i + 1 < ce
					? ch.charCodeAt(i + 1 - cs)
					: i + 1 < len
						? viewCharCodeAt(view, i + 1, ci)
						: 0;
			if (c1 === 47 /* '/' */) {
				const nl = viewIndexOf(view, '\n', i + 2, ci);
				i = nl === -1 ? len : nl;
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const end = viewIndexOf(view, '*/', i + 2, ci);
				i = end === -1 ? len : end + 2;
				continue;
			}
			if (canPrecedeRegexCode(lastNonWsCode, prevWordIsRegexKw)) {
				const reEnd = viewReadRegexLiteralEnd(view, i, ci);
				if (reEnd !== -1) {
					i = reEnd;
					lastNonWsCode = 47;
					prevWordIsRegexKw = false;
					continue;
				}
			}
			lastNonWsCode = 47;
			prevWordIsRegexKw = false;
			i++;
			continue;
		}
		if (isIdentStartCode(c)) {
			const wStart = i;
			let lastIdentCode = c;
			i++;
			while (i < len) {
				if (i >= ce) {
					ci = chunkIndexAt(view, i, ci);
					ch = view.chunks[ci];
					cs = view.starts[ci];
					ce = cs + ch.length;
				}
				const pc = ch.charCodeAt(i - cs);
				if (!isIdentPartCode(pc)) break;
				lastIdentCode = pc;
				i++;
			}
			const wlen = i - wStart;
			prevWordIsRegexKw =
				wlen >= 2 && wlen <= 10
					? wStart >= cs && i <= ce
						? isRegexPrecedingKeywordAt(ch, wStart - cs, wlen)
						: viewIsRegexPrecedingKeywordAt(view, wStart, wlen, ci)
					: false;
			lastNonWsCode = lastIdentCode;
			continue;
		}
		if (c === 40 /* '(' */) paren++;
		else if (c === 41 /* ')' */) paren--;
		else if (c === 91 /* '[' */) bracket++;
		else if (c === 93 /* ']' */) bracket--;
		else if (c === 123 /* '{' */) brace++;
		else if (c === 125 /* '}' */) brace--;
		else if (paren === 0 && bracket === 0 && brace === 0) {
			if (c === 59 /* ';' */) {
				return i + 1;
			}
			if (c === 10 /* '\n' */) {
				const contPrev =
					lastNonWsCode === 61 /* '=' */ ||
					lastNonWsCode === 44 /* ',' */ ||
					lastNonWsCode === 43 /* '+' */ ||
					lastNonWsCode === 45 /* '-' */ ||
					lastNonWsCode === 42 /* '*' */ ||
					lastNonWsCode === 47 /* '/' */ ||
					lastNonWsCode === 63 /* '?' */ ||
					lastNonWsCode === 58 /* ':' */ ||
					lastNonWsCode === 38 /* '&' */ ||
					lastNonWsCode === 124 /* '|' */ ||
					lastNonWsCode === 46; /* '.' */
				if (!contPrev) {
					const nextPos = viewSkipWsAndComments(view, i + 1, ci);
					const nextCode =
						nextPos < len ? viewCharCodeAt(view, nextPos, ci) : 0;
					const contNext =
						nextCode === 46 /* '.' */ ||
						nextCode === 63 /* '?' */ ||
						nextCode === 58 /* ':' */ ||
						nextCode === 44 /* ',' */ ||
						nextCode === 43 /* '+' */ ||
						nextCode === 45 /* '-' */ ||
						nextCode === 42 /* '*' */ ||
						nextCode === 47 /* '/' */ ||
						nextCode === 38 /* '&' */ ||
						nextCode === 124; /* '|' */
					if (!contNext) {
						return i;
					}
				}
			}
		}
		if (c !== 32 && c !== 9 && c !== 13 && c !== 10) {
			lastNonWsCode = c;
			prevWordIsRegexKw = false;
		}
		i++;
	}
	return len;
}

/**
 * Names declared by a `const|let|var` declaration whose text is `view`
 * (scanned from `start`, to `end`). Chunked and zero-allocation across
 * initializers so megabyte `export const` bundles stay flat in memory.
 */
function viewExtractDeclaredNamesFromVarDecl(
	view: EsmChunkedSource,
	start: number,
	end: number,
	hint = 0,
): string[] {
	const names: string[] = [];
	const len = end;
	let depth = 0;
	let inBinding = true;
	let segStart = start;
	let i = start;
	let ci = i < len ? chunkIndexAt(view, i, hint) : 0;
	let ch = view.chunks[ci];
	let cs = view.starts[ci];
	let ce = cs + ch.length;
	let prevNonWsCode = 0;
	let prevWordIsRegexKw = false;
	while (i <= len) {
		let c = 0;
		if (i < len) {
			if (i < cs || i >= ce) {
				ci = chunkIndexAt(view, i, ci);
				ch = view.chunks[ci];
				cs = view.starts[ci];
				ce = cs + ch.length;
			}
			c = ch.charCodeAt(i - cs);
		}
		if (c === 47 /* '/' */) {
			const c1 =
				i + 1 < len
					? i + 1 < ce
						? ch.charCodeAt(i + 1 - cs)
						: viewCharCodeAt(view, i + 1, ci)
					: 0;
			if (c1 === 47 /* '/' */) {
				const nl = viewIndexOf(view, '\n', i + 2, ci);
				i = nl === -1 || nl > len ? len : nl;
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const e2 = viewIndexOf(view, '*/', i + 2, ci);
				i = e2 === -1 || e2 + 2 > len ? len : e2 + 2;
				continue;
			}
			if (canPrecedeRegexCode(prevNonWsCode, prevWordIsRegexKw)) {
				const reEnd = viewReadRegexLiteralEnd(view, i, ci);
				if (reEnd !== -1) {
					i = reEnd > len ? len : reEnd;
					prevNonWsCode = 47;
					prevWordIsRegexKw = false;
					continue;
				}
			}
			prevNonWsCode = 47;
			prevWordIsRegexKw = false;
			i++;
			continue;
		}
		if (c === 39 /* "'" */ || c === 34 /* '"' */) {
			const sEnd = viewReadStringLiteralEnd(view, i, ci);
			i = sEnd > len ? len : sEnd;
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
			continue;
		}
		if (c === 96 /* '`' */) {
			const tEnd = viewReadTemplateLiteralEnd(view, i, ci);
			i = tEnd > len ? len : tEnd;
			prevNonWsCode = 96;
			prevWordIsRegexKw = false;
			continue;
		}
		if (c !== 0 && isIdentStartCode(c)) {
			const wStart = i;
			let lastIdentCode = c;
			i++;
			while (i < len) {
				if (i >= ce) {
					ci = chunkIndexAt(view, i, ci);
					ch = view.chunks[ci];
					cs = view.starts[ci];
					ce = cs + ch.length;
				}
				const pc = ch.charCodeAt(i - cs);
				if (!isIdentPartCode(pc)) break;
				lastIdentCode = pc;
				i++;
			}
			const wlen = i - wStart;
			prevWordIsRegexKw =
				wlen >= 2 && wlen <= 10
					? wStart >= cs && i <= ce
						? isRegexPrecedingKeywordAt(ch, wStart - cs, wlen)
						: viewIsRegexPrecedingKeywordAt(view, wStart, wlen, ci)
					: false;
			prevNonWsCode = lastIdentCode;
			continue;
		}
		if (c === 123 /* '{' */ || c === 91 /* '[' */ || c === 40 /* '(' */) {
			depth++;
		} else if (
			c === 125 /* '}' */ ||
			c === 93 /* ']' */ ||
			c === 41 /* ')' */
		) {
			depth--;
		} else if (depth === 0) {
			if (c === 61 /* '=' */ && inBinding) {
				const lhs = viewSlice(view, segStart, i, ci).trim();
				for (const n of extractBindingNamesFromPattern(lhs)) {
					names.push(n);
				}
				inBinding = false;
			} else if (c === 44 /* ',' */ || c === 59 /* ';' */ || i === len) {
				if (inBinding) {
					const lhs = viewSlice(view, segStart, i, ci).trim();
					for (const n of extractBindingNamesFromPattern(lhs)) {
						names.push(n);
					}
				}
				inBinding = true;
				segStart = i + 1;
			}
		}
		if (c !== 0 && c !== 32 && c !== 9 && c !== 13 && c !== 10) {
			prevNonWsCode = c;
			prevWordIsRegexKw = false;
		}
		i++;
	}
	return names;
}

/**
 * Transforms ES module syntax (`import`, `export`, `import.meta`, dynamic
 * `import()`) into an async function body that uses injected `exports`,
 * `__import(spec)`, and `__importMeta`.
 */
const ESM_KW_RE = /\b(?:import|export)\b/;
const ESM_IMPORT_KW_RE = /\bimport\b/;

function transformEsmToAsyncBody(
	code: string,
	collectedSpecifiers?: Set<string>,
	nestedOnly = false,
): string {
	const len = code.length;
	// Fast path: if the source contains no relevant ESM keyword anywhere,
	// return it untouched in O(n) native indexOf.
	const firstImport = code.indexOf('import');
	const firstExport = nestedOnly ? -1 : code.indexOf('export');
	if (firstImport === -1 && firstExport === -1) {
		return code;
	}
	if (len >= 256 && !(nestedOnly ? ESM_IMPORT_KW_RE : ESM_KW_RE).test(code)) {
		return code;
	}
	const lastImport = firstImport === -1 ? -1 : code.lastIndexOf('import');
	const lastExport = firstExport === -1 ? -1 : code.lastIndexOf('export');
	const lastKeyword = Math.max(lastImport, lastExport);
	const view = buildChunkedSource(code);
	const chunkCount = view.chunks.length;
	const chunks: string[] = [];
	let flushStart = 0;
	let i = 0;
	let braceDepth = 0;
	let tempCounter = 0;
	const templateBraceStack: number[] = [];
	// Chunk-backed structural scanner: each chunk is <= 16 KB (and mostly pure
	// ASCII), so engines with a single-slot UTF-8/UTF-16 string cursor never
	// thrash back to byte 0 on megabyte non-ASCII bundles.
	let winChunkIdx = -1;
	let winStart = -1;
	let winStr = '';
	let winEnd = 0;
	let nextSlash = -1;
	let nextDQuote = -1;
	let nextSQuote = -1;
	let nextTick = -1;
	let nextLBrace = -1;
	let nextRBrace = -1;
	let winImport = -1;
	let winExport = -1;

	const loadChunk = (ci: number): void => {
		winChunkIdx = ci;
		winStart = view.starts[ci];
		winStr = view.chunks[ci];
		winEnd = winStart + winStr.length;
		nextSlash = winStr.indexOf('/');
		nextDQuote = winStr.indexOf('"');
		nextSQuote = winStr.indexOf("'");
		nextTick = winStr.indexOf('`');
		nextLBrace = winStr.indexOf('{');
		nextRBrace = winStr.indexOf('}');
		winImport = winStr.indexOf('import');
		winExport = nestedOnly ? -1 : winStr.indexOf('export');
	};

	const emitReplacement = (
		replaceStart: number,
		replacement: string,
		nextIndex: number,
	): void => {
		if (replaceStart > flushStart) {
			viewAppendSlice(chunks, view, flushStart, replaceStart, winChunkIdx);
		}
		if (replacement.length > 0) {
			chunks.push(replacement);
		}
		flushStart = nextIndex;
	};

	while (i <= lastKeyword) {
		if (winChunkIdx === -1 || i < winStart || i >= winEnd) {
			loadChunk(chunkIndexAt(view, i, winChunkIdx));
		}
		const rel = i - winStart;
		if (nextSlash !== -1 && rel > nextSlash) {
			nextSlash = winStr.indexOf('/', rel);
		}
		if (nextDQuote !== -1 && rel > nextDQuote) {
			nextDQuote = winStr.indexOf('"', rel);
		}
		if (nextSQuote !== -1 && rel > nextSQuote) {
			nextSQuote = winStr.indexOf("'", rel);
		}
		if (nextTick !== -1 && rel > nextTick) {
			nextTick = winStr.indexOf('`', rel);
		}
		if (nextLBrace !== -1 && rel > nextLBrace) {
			nextLBrace = winStr.indexOf('{', rel);
		}
		if (nextRBrace !== -1 && rel > nextRBrace) {
			nextRBrace = winStr.indexOf('}', rel);
		}
		if (winImport !== -1 && rel > winImport) {
			winImport = winStr.indexOf('import', rel);
		}
		if (winExport !== -1 && rel > winExport) {
			winExport = winStr.indexOf('export', rel);
		}

		let nextRel = winStr.length;
		if (winImport !== -1 && winImport < nextRel) nextRel = winImport;
		if (winExport !== -1 && winExport < nextRel) nextRel = winExport;
		if (nextSlash !== -1 && nextSlash < nextRel) nextRel = nextSlash;
		if (nextDQuote !== -1 && nextDQuote < nextRel) nextRel = nextDQuote;
		if (nextSQuote !== -1 && nextSQuote < nextRel) nextRel = nextSQuote;
		if (nextTick !== -1 && nextTick < nextRel) nextRel = nextTick;
		if (nextLBrace !== -1 && nextLBrace < nextRel) nextRel = nextLBrace;
		if (nextRBrace !== -1 && nextRBrace < nextRel) nextRel = nextRBrace;
		if (nextRel >= winStr.length) {
			if (winChunkIdx + 1 >= chunkCount) break;
			// Handle rare `import`/`export` straddling a chunk boundary.
			const nextChunk = view.chunks[winChunkIdx + 1];
			if (
				winStr.length > 0 &&
				nextChunk.length > 0 &&
				isIdentPartCode(winStr.charCodeAt(winStr.length - 1)) &&
				isIdentPartCode(nextChunk.charCodeAt(0))
			) {
				const bStart = Math.max(winStart, winEnd - 5);
				const bEnd = Math.min(len, winEnd + 5);
				const bridge = viewSlice(view, bStart, bEnd, winChunkIdx);
				const bi = bridge.indexOf('import');
				const be = nestedOnly ? -1 : bridge.indexOf('export');
				let hit = -1;
				if (bi !== -1 && bStart + bi >= i && bStart + bi < winEnd) {
					hit = bStart + bi;
				}
				if (
					be !== -1 &&
					bStart + be >= i &&
					bStart + be < winEnd &&
					(hit === -1 || bStart + be < hit)
				) {
					hit = bStart + be;
				}
				if (hit !== -1) {
					i = hit;
					const c = viewCharCodeAt(view, i, winChunkIdx);
					const wordStart = i;
					i += 6;
					if (!(
						(wordStart > 0 &&
							isIdentPartCode(
								viewCharCodeAt(view, wordStart - 1, winChunkIdx),
							)) ||
						(i < len && isIdentPartCode(viewCharCodeAt(view, i, winChunkIdx)))
					)) {
						const prevIdx = viewPrevNonWsIndexBefore(
							view,
							wordStart,
							winChunkIdx,
						);
						const prevNonWsCode =
							prevIdx >= 0 ? viewCharCodeAt(view, prevIdx, winChunkIdx) : 0;
						if (c === 105 /* 'i' */ && prevNonWsCode !== 46 /* '.' */) {
							const afterWs = viewSkipWsAndComments(view, i, winChunkIdx);
							if (viewCharCodeAt(view, afterWs, winChunkIdx) === 46) {
								const afterDot = viewSkipWsAndComments(
									view,
									afterWs + 1,
									winChunkIdx,
								);
								if (
									viewIsWordAt(view, afterDot, 'meta', winChunkIdx) &&
									!isIdentPartCode(
										viewCharCodeAt(view, afterDot + 4, winChunkIdx),
									)
								) {
									emitReplacement(wordStart, '__importMeta', afterDot + 4);
									i = afterDot + 4;
									continue;
								}
							}
							if (
								viewCharCodeAt(view, afterWs, winChunkIdx) === 40 &&
								!viewIsMethodDefinitionParen(view, afterWs, winChunkIdx)
							) {
								emitReplacement(wordStart, '__import', i);
								continue;
							}
						}
					}
					continue;
				}
			}
			i = winEnd;
			continue;
		}
		i = winStart + nextRel;
		const c = winStr.charCodeAt(nextRel);

		// Skip line / block comments and regex literals.
		if (c === 47 /* '/' */) {
			const c1 =
				nextRel + 1 < winStr.length
					? winStr.charCodeAt(nextRel + 1)
					: i + 1 < len
						? viewCharCodeAt(view, i + 1, winChunkIdx)
						: 0;
			if (c1 === 47 /* '/' */) {
				const nlRel = winStr.indexOf('\n', nextRel + 2);
				if (nlRel !== -1) {
					i = winStart + nlRel + 1;
				} else {
					const nl = viewIndexOf(view, '\n', winEnd, winChunkIdx);
					i = nl === -1 ? len : nl + 1;
				}
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const endRel = winStr.indexOf('*/', nextRel + 2);
				if (endRel !== -1) {
					i = winStart + endRel + 2;
				} else {
					const end = viewIndexOf(
						view,
						'*/',
						winEnd > i + 2 ? winEnd - 1 : i + 2,
						winChunkIdx,
					);
					i = end === -1 ? len : end + 2;
				}
				continue;
			}
			if (viewCanSlashStartRegexAt(view, i, winChunkIdx)) {
				const reEnd = viewReadRegexLiteralEnd(view, i, winChunkIdx);
				if (reEnd !== -1) {
					i = reEnd;
					continue;
				}
			}
			i++;
			continue;
		}
		// Skip single/double quoted strings.
		if (c === 39 /* "'" */ || c === 34 /* '"' */) {
			const endRel = readStringLiteralEndInWindow(winStr, nextRel);
			i =
				endRel !== -1
					? winStart + endRel
					: viewReadStringLiteralEnd(view, i, winChunkIdx);
			continue;
		}
		// Handle template literals while still allowing import.meta inside ${...}.
		if (c === 96 /* '`' */) {
			const seg = viewScanTemplateLiteralSegment(view, i + 1, winChunkIdx);
			i = seg.end;
			if (seg.enteredExpr) {
				braceDepth++;
				templateBraceStack.push(braceDepth);
			}
			continue;
		}

		if (c === 123 /* '{' */) {
			braceDepth++;
			i++;
			continue;
		}
		if (c === 125 /* '}' */) {
			if (
				templateBraceStack.length > 0 &&
				templateBraceStack[templateBraceStack.length - 1] === braceDepth
			) {
				templateBraceStack.pop();
				braceDepth--;
				const seg = viewScanTemplateLiteralSegment(view, i + 1, winChunkIdx);
				i = seg.end;
				if (seg.enteredExpr) {
					braceDepth++;
					templateBraceStack.push(braceDepth);
				}
				continue;
			}
			braceDepth = Math.max(0, braceDepth - 1);
			i++;
			continue;
		}

		// Keyword match (`import` or `export`): verify full JS identifier
		// boundaries and ensure it is not a member property access (`obj.import`).
		const wordStart = i;
		const wordLen = 6;
		i += 6;
		if (
			(wordStart > 0 &&
				isIdentPartCode(viewCharCodeAt(view, wordStart - 1, winChunkIdx))) ||
			(i < len && isIdentPartCode(viewCharCodeAt(view, i, winChunkIdx)))
		) {
			continue;
		}
		const prevIdx = viewPrevNonWsIndexBefore(view, wordStart, winChunkIdx);
		const prevNonWsCode =
			prevIdx >= 0 ? viewCharCodeAt(view, prevIdx, winChunkIdx) : 0;

		if (
			wordLen === 6 &&
			c === 105 /* 'i' */ &&
			prevNonWsCode !== 46 /* '.' */
		) {
			const afterWs = viewSkipWsAndComments(view, i, winChunkIdx);
			// import.meta -> __importMeta
			if (viewCharCodeAt(view, afterWs, winChunkIdx) === 46 /* '.' */) {
				const afterDot = viewSkipWsAndComments(view, afterWs + 1, winChunkIdx);
				if (
					viewIsWordAt(view, afterDot, 'meta', winChunkIdx) &&
					!isIdentPartCode(viewCharCodeAt(view, afterDot + 4, winChunkIdx))
				) {
					emitReplacement(wordStart, '__importMeta', afterDot + 4);
					i = afterDot + 4;
					continue;
				}
			}
			// Dynamic import(...) -> __import(...)
			if (
				viewCharCodeAt(view, afterWs, winChunkIdx) === 40 /* '(' */ &&
				!viewIsMethodDefinitionParen(view, afterWs, winChunkIdx)
			) {
				emitReplacement(wordStart, '__import', i);
				continue;
			}
			// Static top-level import statement.
			if (braceDepth === 0) {
				const nextCode = viewCharCodeAt(view, afterWs, winChunkIdx);
				// Side-effect import: import 'spec';
				if (nextCode === 39 || nextCode === 34) {
					const strEnd = viewReadStringLiteralEnd(view, afterWs, winChunkIdx);
					const specLit = viewSlice(view, afterWs, strEnd, winChunkIdx);
					if (collectedSpecifiers) {
						if (specLit.length > 2 && specLit.indexOf('\\') === -1) {
							collectedSpecifiers.add(specLit.slice(1, -1));
						} else {
							try {
								const rawSpec = specLit.slice(1, -1);
								const unesc = rawSpec.includes("\\'")
									? rawSpec.replace(SPEC_ESC_SQ_RE, "'")
									: rawSpec;
								const parsed = JSON.parse(
									specLit.startsWith("'")
										? `"${unesc.includes('"') ? unesc.replace(SPEC_ESC_DQ_RE, '\\"') : unesc}"`
										: specLit,
								);
								if (typeof parsed === 'string' && parsed) {
									collectedSpecifiers.add(parsed);
								}
							} catch {
								// Ignore dynamic or unusual escapes.
							}
						}
					}
					let stmtEnd = viewSkipImportAttributes(view, strEnd, winChunkIdx);
					if (viewCharCodeAt(view, stmtEnd, winChunkIdx) === 59 /* ';' */) {
						stmtEnd++;
					}
					emitReplacement(wordStart, `await __import(${specLit});`, stmtEnd);
					i = stmtEnd;
					continue;
				}
				// Find the `from 'spec'` clause.
				const fromMatch = viewFindImportFromClause(view, afterWs, winChunkIdx);
				if (fromMatch) {
					const clause = viewSlice(
						view,
						afterWs,
						fromMatch.fromStart,
						winChunkIdx,
					).trim();
					const specLit = fromMatch.specLiteral;
					if (collectedSpecifiers) {
						if (specLit.length > 2 && specLit.indexOf('\\') === -1) {
							collectedSpecifiers.add(specLit.slice(1, -1));
						} else {
							try {
								const rawSpec = specLit.slice(1, -1);
								const unesc = rawSpec.includes("\\'")
									? rawSpec.replace(SPEC_ESC_SQ_RE, "'")
									: rawSpec;
								const parsed = JSON.parse(
									specLit.startsWith("'")
										? `"${unesc.includes('"') ? unesc.replace(SPEC_ESC_DQ_RE, '\\"') : unesc}"`
										: specLit,
								);
								if (typeof parsed === 'string' && parsed) {
									collectedSpecifiers.add(parsed);
								}
							} catch {
								// Ignore dynamic or unusual escapes.
							}
						}
					}
					const tmp = `__stomp_m${tempCounter++}`;
					emitReplacement(
						wordStart,
						rewriteImportClause(clause, specLit, tmp),
						fromMatch.end,
					);
					i = fromMatch.end;
					continue;
				}
			}
		}

		if (
			!nestedOnly &&
			wordLen === 6 &&
			c === 101 /* 'e' */ &&
			prevNonWsCode !== 46 /* '.' */ &&
			braceDepth === 0 &&
			viewIsWordAt(view, wordStart, 'export', winChunkIdx)
		) {
			const afterWs = viewSkipWsAndComments(view, i, winChunkIdx);
			const restHead = viewSlice(view, afterWs, afterWs + 96, winChunkIdx);

			// export default ...
			if (restHead.startsWith('default') && !isIdentPart(restHead[7] ?? '')) {
				const afterDef = skipWsAndComments(code, afterWs + 7);
				const defHead = code.slice(afterDef, afterDef + 96);
				const namedFnMatch =
					/^(async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][\w$]*)\s*\(/.exec(
						defHead,
					);
				if (namedFnMatch) {
					const fnName = namedFnMatch[2];
					emitReplacement(wordStart, `exports.default = ${fnName}; `, afterDef);
					i = afterDef;
					continue;
				}
				const anonFnMatch = /^(async\s+)?function(?:\s*\*)?\s*\(/.exec(defHead);
				if (anonFnMatch) {
					const openBrace = findAnonFunctionBodyOpenBrace(code, afterDef);
					if (openBrace !== -1) {
						const fnEnd = findBracedBlockEnd(code, openBrace);
						if (fnEnd !== -1) {
							const transformedFn = transformEsmToAsyncBody(
								code.slice(afterDef, fnEnd),
								undefined,
								true,
							);
							let stmtEnd = skipWsAndComments(code, fnEnd);
							if (code.charCodeAt(stmtEnd) === 59 /* ';' */) stmtEnd++;
							emitReplacement(
								wordStart,
								`exports.default = ${transformedFn};`,
								stmtEnd,
							);
							i = stmtEnd;
							continue;
						}
					}
				}
				const namedClassMatch = /^class\s+([A-Za-z_$][\w$]*)\b/.exec(defHead);
				if (namedClassMatch) {
					const clsName = namedClassMatch[1];
					const openBrace = findClassBodyOpenBrace(
						code,
						afterDef + namedClassMatch[0].length,
					);
					if (openBrace !== -1) {
						const clsEnd = findBracedBlockEnd(code, openBrace);
						if (clsEnd !== -1) {
							const transformedCls = transformEsmToAsyncBody(
								code.slice(afterDef, clsEnd),
								undefined,
								true,
							);
							let stmtEnd = skipWsAndComments(code, clsEnd);
							if (code.charCodeAt(stmtEnd) === 59 /* ';' */) stmtEnd++;
							emitReplacement(
								wordStart,
								`${transformedCls} exports.default = ${clsName};`,
								stmtEnd,
							);
							i = stmtEnd;
							continue;
						}
					}
					emitReplacement(
						wordStart,
						`const ${clsName} = exports.default = `,
						afterDef,
					);
					i = afterDef;
					continue;
				}
				const anonClassMatch = /^class(?=\s|\{)/.exec(defHead);
				if (anonClassMatch) {
					const openBrace = findClassBodyOpenBrace(code, afterDef + 5);
					if (openBrace !== -1) {
						const clsEnd = findBracedBlockEnd(code, openBrace);
						if (clsEnd !== -1) {
							const transformedCls = transformEsmToAsyncBody(
								code.slice(afterDef, clsEnd),
								undefined,
								true,
							);
							let stmtEnd = skipWsAndComments(code, clsEnd);
							if (code.charCodeAt(stmtEnd) === 59 /* ';' */) stmtEnd++;
							emitReplacement(
								wordStart,
								`exports.default = ${transformedCls};`,
								stmtEnd,
							);
							i = stmtEnd;
							continue;
						}
					}
				}
				emitReplacement(wordStart, 'exports.default = ', afterDef);
				i = afterDef;
				continue;
			}

			// export * [as ns] from 'spec';
			if (code.charCodeAt(afterWs) === 42 /* '*' */) {
				const starFrom = findImportFromClause(code, afterWs + 1);
				if (starFrom) {
					const between = code.slice(afterWs + 1, starFrom.fromStart).trim();
					const asMatch =
						/^as(?:\s+([A-Za-z_$][\w$]*)|\s*(['"][^'"]*['"]))$/.exec(between);
					let rep: string;
					if (asMatch) {
						const nsKey = asMatch[1] ?? asMatch[2];
						rep = `${formatPropAccess('exports', nsKey)} = await __import(${starFrom.specLiteral});`;
					} else {
						const tmp = `__stomp_re${tempCounter++}`;
						rep = `{ const ${tmp} = await __import(${starFrom.specLiteral}); for (const __stomp_k in ${tmp}) { if (__stomp_k !== 'default') exports[__stomp_k] = ${tmp}[__stomp_k]; } }`;
					}
					emitReplacement(wordStart, rep, starFrom.end);
					i = starFrom.end;
					continue;
				}
			}

			// export { ... } [from 'spec'];
			if (viewCharCodeAt(view, afterWs, winChunkIdx) === 123 /* '{' */) {
				const closeEnd = viewFindBracedBlockEnd(view, afterWs, winChunkIdx);
				if (closeEnd !== -1) {
					const listText = viewSlice(
						view,
						afterWs + 1,
						closeEnd - 1,
						winChunkIdx,
					);
					const pairs = parseImportExportSpecifiers(listText);
					const afterClose = viewSkipWsAndComments(view, closeEnd, winChunkIdx);
					if (
						viewIsWordAt(view, afterClose, 'from', winChunkIdx) &&
						!isIdentPartCode(viewCharCodeAt(view, afterClose + 4, winChunkIdx))
					) {
						const afterFrom = viewSkipWsAndComments(
							view,
							afterClose + 4,
							winChunkIdx,
						);
						const afterFromCode = viewCharCodeAt(view, afterFrom, winChunkIdx);
						if (afterFromCode === 39 || afterFromCode === 34) {
							const strEnd = viewReadStringLiteralEnd(
								view,
								afterFrom,
								winChunkIdx,
							);
							const specLit = viewSlice(view, afterFrom, strEnd, winChunkIdx);
							let stmtEnd = viewSkipImportAttributes(view, strEnd, winChunkIdx);
							if (viewCharCodeAt(view, stmtEnd, winChunkIdx) === 59 /* ';' */) {
								stmtEnd++;
							}
							const tmp = `__stomp_re${tempCounter++}`;
							let assigns = '';
							for (let pi = 0; pi < pairs.length; pi++) {
								const p = pairs[pi]!;
								const part = `${formatPropAccess('exports', p.local)} = ${formatPropAccess(tmp, p.imported)};`;
								assigns = pi === 0 ? part : `${assigns} ${part}`;
							}
							emitReplacement(
								wordStart,
								`{ const ${tmp} = await __import(${specLit}); ${assigns} }`,
								stmtEnd,
							);
							i = stmtEnd;
							continue;
						}
					}
					let stmtEnd = afterClose;
					if (viewCharCodeAt(view, stmtEnd, winChunkIdx) === 59 /* ';' */) {
						stmtEnd++;
					}
					let assigns = '';
					for (let pi = 0; pi < pairs.length; pi++) {
						const p = pairs[pi]!;
						const part = `${formatPropAccess('exports', p.local)} = ${p.imported};`;
						assigns = pi === 0 ? part : `${assigns} ${part}`;
					}
					emitReplacement(wordStart, assigns, stmtEnd);
					i = stmtEnd;
					continue;
				}
			}

			// export [async] function[*] name(...)
			const fnMatch =
				/^(async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][\w$]*)\s*\(/.exec(
					restHead,
				);
			if (fnMatch) {
				const fnName = fnMatch[2];
				emitReplacement(wordStart, `exports.${fnName} = ${fnName}; `, afterWs);
				i = afterWs;
				continue;
			}

			// export class Name ...
			const classMatch = /^class\s+([A-Za-z_$][\w$]*)\b/.exec(restHead);
			if (classMatch) {
				const clsName = classMatch[1];
				const openBrace = findClassBodyOpenBrace(
					code,
					afterWs + classMatch[0].length,
				);
				if (openBrace !== -1) {
					const clsEnd = viewFindBracedBlockEnd(view, openBrace, winChunkIdx);
					if (clsEnd !== -1) {
						const transformedCls = transformEsmToAsyncBody(
							code.slice(afterWs, clsEnd),
							undefined,
							true,
						);
						let stmtEnd = skipWsAndComments(code, clsEnd);
						if (code.charCodeAt(stmtEnd) === 59 /* ';' */) stmtEnd++;
						emitReplacement(
							wordStart,
							`${transformedCls} exports.${clsName} = ${clsName};`,
							stmtEnd,
						);
						i = stmtEnd;
						continue;
					}
				}
				emitReplacement(
					wordStart,
					`const ${clsName} = exports.${clsName} = `,
					afterWs,
				);
				i = afterWs;
				continue;
			}

			// export const|let|var ...
			const varMatch = /^(const|let|var)\b/.exec(restHead);
			if (varMatch) {
				const declEnd = viewFindDeclarationEnd(view, afterWs, winChunkIdx);
				const kwLen = (/^(?:const|let|var)(?=\s|[{[])\s*/.exec(restHead) ?? [
					'',
				])[0].length;
				const names = viewExtractDeclaredNamesFromVarDecl(
					view,
					afterWs + kwLen,
					declEnd,
					winChunkIdx,
				);
				let assigns = '';
				for (let i = 0; i < names.length; i++) {
					const n = names[i];
					if (i > 0) assigns += ' ';
					assigns += `exports.${n} = ${n};`;
				}
				const importPos = viewIndexOf(view, 'import', afterWs, winChunkIdx);
				const hasImportInDecl = importPos !== -1 && importPos < declEnd;
				if (!hasImportInDecl) {
					let tailPos = declEnd - 1;
					let tailCi =
						tailPos >= afterWs ? chunkIndexAt(view, tailPos, winChunkIdx) : 0;
					while (tailPos >= afterWs) {
						tailCi = chunkIndexAt(view, tailPos, tailCi);
						const tc = view.chunks[tailCi].charCodeAt(
							tailPos - view.starts[tailCi],
						);
						if (tc !== 32 && tc !== 9 && tc !== 13 && tc !== 10) break;
						tailPos--;
					}
					const needsSemi =
						tailPos < afterWs ||
						view.chunks[tailCi].charCodeAt(tailPos - view.starts[tailCi]) !==
							59; /* ';' */
					emitReplacement(wordStart, '', afterWs);
					emitReplacement(
						declEnd,
						`${needsSemi ? ';' : ''} ${assigns}`,
						declEnd,
					);
				} else {
					const declBody = code.slice(afterWs, declEnd);
					const transformedDecl = transformEsmToAsyncBody(
						declBody,
						undefined,
						true,
					);
					const needsSemi = !transformedDecl.trimEnd().endsWith(';');
					emitReplacement(
						wordStart,
						`${transformedDecl}${needsSemi ? ';' : ''} ${assigns}`,
						declEnd,
					);
				}
				i = declEnd;
				continue;
			}
		}
	}

	if (chunks.length === 0) return code;
	if (flushStart < len) {
		viewAppendSlice(chunks, view, flushStart, len, winChunkIdx);
	}
	return chunks.join('');
}

/**
 * Rewrites dynamic `import(...)` expressions in classic scripts to invoke
 * `importCallee(...)`, leaving strings, comments, regexes, template literal text,
 * `import.meta`, member accesses (`obj.import(...)`), and method definitions
 * untouched.
 */
const CLASSIC_IMPORT_CALL_RE = /\bimport\s*(?:\(|\/[/*])/;

function rewriteClassicDynamicImports(
	code: string,
	importCallee: string,
): string {
	const firstImport = code.indexOf('import');
	if (firstImport === -1 || !CLASSIC_IMPORT_CALL_RE.test(code)) {
		return code;
	}
	const lastImport = code.lastIndexOf('import');
	const len = code.length;
	const view = buildChunkedSource(code);
	const chunkCount = view.chunks.length;
	const chunks: string[] = [];
	let flushStart = 0;
	let i = 0;
	let braceDepth = 0;
	const templateBraceStack: number[] = [];
	let winChunkIdx = -1;
	let winStart = -1;
	let winStr = '';
	let winEnd = 0;
	let nextSlash = -1;
	let nextDQuote = -1;
	let nextSQuote = -1;
	let nextTick = -1;
	let nextLBrace = -1;
	let nextRBrace = -1;
	let winImport = -1;

	const loadChunk = (ci: number): void => {
		winChunkIdx = ci;
		winStart = view.starts[ci];
		winStr = view.chunks[ci];
		winEnd = winStart + winStr.length;
		nextSlash = winStr.indexOf('/');
		nextDQuote = winStr.indexOf('"');
		nextSQuote = winStr.indexOf("'");
		nextTick = winStr.indexOf('`');
		nextLBrace = winStr.indexOf('{');
		nextRBrace = winStr.indexOf('}');
		winImport = winStr.indexOf('import');
	};

	const emitReplacement = (
		replaceStart: number,
		replacement: string,
		nextIndex: number,
	): void => {
		if (replaceStart > flushStart) {
			viewAppendSlice(chunks, view, flushStart, replaceStart, winChunkIdx);
		}
		if (replacement.length > 0) {
			chunks.push(replacement);
		}
		flushStart = nextIndex;
	};

	while (i <= lastImport) {
		if (winChunkIdx === -1 || i < winStart || i >= winEnd) {
			loadChunk(chunkIndexAt(view, i, winChunkIdx));
		}
		const rel = i - winStart;
		if (nextSlash !== -1 && rel > nextSlash) {
			nextSlash = winStr.indexOf('/', rel);
		}
		if (nextDQuote !== -1 && rel > nextDQuote) {
			nextDQuote = winStr.indexOf('"', rel);
		}
		if (nextSQuote !== -1 && rel > nextSQuote) {
			nextSQuote = winStr.indexOf("'", rel);
		}
		if (nextTick !== -1 && rel > nextTick) {
			nextTick = winStr.indexOf('`', rel);
		}
		if (nextLBrace !== -1 && rel > nextLBrace) {
			nextLBrace = winStr.indexOf('{', rel);
		}
		if (nextRBrace !== -1 && rel > nextRBrace) {
			nextRBrace = winStr.indexOf('}', rel);
		}
		if (winImport !== -1 && rel > winImport) {
			winImport = winStr.indexOf('import', rel);
		}

		let nextRel = winStr.length;
		if (winImport !== -1 && winImport < nextRel) nextRel = winImport;
		if (nextSlash !== -1 && nextSlash < nextRel) nextRel = nextSlash;
		if (nextDQuote !== -1 && nextDQuote < nextRel) nextRel = nextDQuote;
		if (nextSQuote !== -1 && nextSQuote < nextRel) nextRel = nextSQuote;
		if (nextTick !== -1 && nextTick < nextRel) nextRel = nextTick;
		if (nextLBrace !== -1 && nextLBrace < nextRel) nextRel = nextLBrace;
		if (nextRBrace !== -1 && nextRBrace < nextRel) nextRel = nextRBrace;

		if (nextRel >= winStr.length) {
			if (winChunkIdx + 1 >= chunkCount) break;
			// Handle rare `import` straddling a chunk boundary.
			const nextChunk = view.chunks[winChunkIdx + 1];
			if (
				winStr.length > 0 &&
				nextChunk.length > 0 &&
				isIdentPartCode(winStr.charCodeAt(winStr.length - 1)) &&
				isIdentPartCode(nextChunk.charCodeAt(0))
			) {
				const bStart = Math.max(winStart, winEnd - 5);
				const bEnd = Math.min(len, winEnd + 5);
				const bridge = viewSlice(view, bStart, bEnd, winChunkIdx);
				const bi = bridge.indexOf('import');
				if (bi !== -1 && bStart + bi >= i && bStart + bi < winEnd) {
					const wordStart = bStart + bi;
					i = wordStart + 6;
					if (!(
						(wordStart > 0 &&
							isIdentPartCode(
								viewCharCodeAt(view, wordStart - 1, winChunkIdx),
							)) ||
						(i < len && isIdentPartCode(viewCharCodeAt(view, i, winChunkIdx)))
					)) {
						const prevIdx = viewPrevNonWsIndexBefore(
							view,
							wordStart,
							winChunkIdx,
						);
						const prevNonWsCode =
							prevIdx >= 0 ? viewCharCodeAt(view, prevIdx, winChunkIdx) : 0;
						if (prevNonWsCode !== 46 /* '.' */) {
							const afterWs = viewSkipWsAndComments(view, i, winChunkIdx);
							if (
								viewCharCodeAt(view, afterWs, winChunkIdx) === 40 /* '(' */ &&
								!viewIsMethodDefinitionParen(view, afterWs, winChunkIdx)
							) {
								emitReplacement(wordStart, importCallee, i);
							}
						}
					}
					continue;
				}
			}
			i = winEnd;
			continue;
		}

		i = winStart + nextRel;
		const c = winStr.charCodeAt(nextRel);

		// Skip line / block comments and regex literals.
		if (c === 47 /* '/' */) {
			const c1 =
				nextRel + 1 < winStr.length
					? winStr.charCodeAt(nextRel + 1)
					: i + 1 < len
						? viewCharCodeAt(view, i + 1, winChunkIdx)
						: 0;
			if (c1 === 47 /* '/' */) {
				const nlRel = winStr.indexOf('\n', nextRel + 2);
				if (nlRel !== -1) {
					i = winStart + nlRel + 1;
				} else {
					const nl = viewIndexOf(view, '\n', winEnd, winChunkIdx);
					i = nl === -1 ? len : nl + 1;
				}
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const endRel = winStr.indexOf('*/', nextRel + 2);
				if (endRel !== -1) {
					i = winStart + endRel + 2;
				} else {
					const end = viewIndexOf(
						view,
						'*/',
						winEnd > i + 2 ? winEnd - 1 : i + 2,
						winChunkIdx,
					);
					i = end === -1 ? len : end + 2;
				}
				continue;
			}
			if (viewCanSlashStartRegexAt(view, i, winChunkIdx)) {
				const reEnd = viewReadRegexLiteralEnd(view, i, winChunkIdx);
				if (reEnd !== -1) {
					i = reEnd;
					continue;
				}
			}
			i++;
			continue;
		}
		// Skip single/double quoted strings.
		if (c === 39 /* "'" */ || c === 34 /* '"' */) {
			const endRel = readStringLiteralEndInWindow(winStr, nextRel);
			i =
				endRel !== -1
					? winStart + endRel
					: viewReadStringLiteralEnd(view, i, winChunkIdx);
			continue;
		}
		// Skip template literal text while still rewriting dynamic import() inside ${...}.
		if (c === 96 /* '`' */) {
			const seg = viewScanTemplateLiteralSegment(view, i + 1, winChunkIdx);
			i = seg.end;
			if (seg.enteredExpr) {
				braceDepth++;
				templateBraceStack.push(braceDepth);
			}
			continue;
		}

		if (c === 123 /* '{' */) {
			braceDepth++;
			i++;
			continue;
		}
		if (c === 125 /* '}' */) {
			if (
				templateBraceStack.length > 0 &&
				templateBraceStack[templateBraceStack.length - 1] === braceDepth
			) {
				templateBraceStack.pop();
				braceDepth--;
				const seg = viewScanTemplateLiteralSegment(view, i + 1, winChunkIdx);
				i = seg.end;
				if (seg.enteredExpr) {
					braceDepth++;
					templateBraceStack.push(braceDepth);
				}
				continue;
			}
			braceDepth = Math.max(0, braceDepth - 1);
			i++;
			continue;
		}

		// Keyword match (`import`): verify full JS identifier boundaries, not a
		// member property access (`obj.import`), and followed by `(` (not a
		// method definition).
		const wordStart = i;
		i += 6;
		if (
			(wordStart > 0 &&
				isIdentPartCode(viewCharCodeAt(view, wordStart - 1, winChunkIdx))) ||
			(i < len && isIdentPartCode(viewCharCodeAt(view, i, winChunkIdx)))
		) {
			continue;
		}
		const prevIdx = viewPrevNonWsIndexBefore(view, wordStart, winChunkIdx);
		const prevNonWsCode =
			prevIdx >= 0 ? viewCharCodeAt(view, prevIdx, winChunkIdx) : 0;
		if (prevNonWsCode === 46 /* '.' */) {
			continue;
		}
		const afterWs = viewSkipWsAndComments(view, i, winChunkIdx);
		if (
			viewCharCodeAt(view, afterWs, winChunkIdx) === 40 /* '(' */ &&
			!viewIsMethodDefinitionParen(view, afterWs, winChunkIdx)
		) {
			emitReplacement(wordStart, importCallee, i);
		}
	}

	if (chunks.length === 0) return code;
	if (flushStart < len) {
		viewAppendSlice(chunks, view, flushStart, len, winChunkIdx);
	}
	return chunks.join('');
}

function hasTopLevelEsmSyntax(code: string): boolean {
	const firstImport = code.indexOf('import');
	const firstExport = code.indexOf('export');
	if (firstImport === -1 && firstExport === -1) {
		return false;
	}
	if (code.length >= 256 && !ESM_KW_RE.test(code)) {
		return false;
	}
	const lastImport = firstImport === -1 ? -1 : code.lastIndexOf('import');
	const lastExport = firstExport === -1 ? -1 : code.lastIndexOf('export');
	const lastKeyword = Math.max(lastImport, lastExport);
	const len = code.length;
	const view = buildChunkedSource(code);
	const chunkCount = view.chunks.length;
	let i = 0;
	let braceDepth = 0;
	let winChunkIdx = -1;
	let winStart = -1;
	let winStr = '';
	let winEnd = 0;
	let nextSlash = -1;
	let nextDQuote = -1;
	let nextSQuote = -1;
	let nextTick = -1;
	let nextLBrace = -1;
	let nextRBrace = -1;
	let winImport = -1;
	let winExport = -1;

	const loadChunk = (ci: number): void => {
		winChunkIdx = ci;
		winStart = view.starts[ci];
		winStr = view.chunks[ci];
		winEnd = winStart + winStr.length;
		nextSlash = winStr.indexOf('/');
		nextDQuote = winStr.indexOf('"');
		nextSQuote = winStr.indexOf("'");
		nextTick = winStr.indexOf('`');
		nextLBrace = winStr.indexOf('{');
		nextRBrace = winStr.indexOf('}');
		winImport = winStr.indexOf('import');
		winExport = winStr.indexOf('export');
	};

	while (i <= lastKeyword) {
		if (winChunkIdx === -1 || i < winStart || i >= winEnd) {
			loadChunk(chunkIndexAt(view, i, winChunkIdx));
		}
		const rel = i - winStart;
		if (nextSlash !== -1 && rel > nextSlash) {
			nextSlash = winStr.indexOf('/', rel);
		}
		if (nextDQuote !== -1 && rel > nextDQuote) {
			nextDQuote = winStr.indexOf('"', rel);
		}
		if (nextSQuote !== -1 && rel > nextSQuote) {
			nextSQuote = winStr.indexOf("'", rel);
		}
		if (nextTick !== -1 && rel > nextTick) {
			nextTick = winStr.indexOf('`', rel);
		}
		if (nextLBrace !== -1 && rel > nextLBrace) {
			nextLBrace = winStr.indexOf('{', rel);
		}
		if (nextRBrace !== -1 && rel > nextRBrace) {
			nextRBrace = winStr.indexOf('}', rel);
		}
		if (winImport !== -1 && rel > winImport) {
			winImport = winStr.indexOf('import', rel);
		}
		if (winExport !== -1 && rel > winExport) {
			winExport = winStr.indexOf('export', rel);
		}

		let nextRel = winStr.length;
		if (winImport !== -1 && winImport < nextRel) nextRel = winImport;
		if (winExport !== -1 && winExport < nextRel) nextRel = winExport;
		if (nextSlash !== -1 && nextSlash < nextRel) nextRel = nextSlash;
		if (nextDQuote !== -1 && nextDQuote < nextRel) nextRel = nextDQuote;
		if (nextSQuote !== -1 && nextSQuote < nextRel) nextRel = nextSQuote;
		if (nextTick !== -1 && nextTick < nextRel) nextRel = nextTick;
		if (nextLBrace !== -1 && nextLBrace < nextRel) nextRel = nextLBrace;
		if (nextRBrace !== -1 && nextRBrace < nextRel) nextRel = nextRBrace;
		if (nextRel >= winStr.length) {
			if (winChunkIdx + 1 >= chunkCount) return false;
			i = winEnd;
			continue;
		}
		i = winStart + nextRel;
		const c = winStr.charCodeAt(nextRel);
		if (c === 47 /* '/' */) {
			const c1 =
				nextRel + 1 < winStr.length
					? winStr.charCodeAt(nextRel + 1)
					: i + 1 < len
						? viewCharCodeAt(view, i + 1, winChunkIdx)
						: 0;
			if (c1 === 47 /* '/' */) {
				const nlRel = winStr.indexOf('\n', nextRel + 2);
				if (nlRel !== -1) {
					i = winStart + nlRel + 1;
				} else {
					const nl = viewIndexOf(view, '\n', winEnd, winChunkIdx);
					i = nl === -1 ? len : nl + 1;
				}
				continue;
			}
			if (c1 === 42 /* '*' */) {
				const endRel = winStr.indexOf('*/', nextRel + 2);
				if (endRel !== -1) {
					i = winStart + endRel + 2;
				} else {
					const end = viewIndexOf(
						view,
						'*/',
						winEnd > i + 2 ? winEnd - 1 : i + 2,
						winChunkIdx,
					);
					i = end === -1 ? len : end + 2;
				}
				continue;
			}
			if (viewCanSlashStartRegexAt(view, i, winChunkIdx)) {
				const reEnd = viewReadRegexLiteralEnd(view, i, winChunkIdx);
				if (reEnd !== -1) {
					i = reEnd;
					continue;
				}
			}
			i++;
			continue;
		}
		if (c === 39 /* "'" */ || c === 34 /* '"' */) {
			const endRel = readStringLiteralEndInWindow(winStr, nextRel);
			i =
				endRel !== -1
					? winStart + endRel
					: viewReadStringLiteralEnd(view, i, winChunkIdx);
			continue;
		}
		if (c === 96 /* '`' */) {
			const seg = viewScanTemplateLiteralSegment(view, i + 1, winChunkIdx);
			i = seg.end;
			continue;
		}
		if (c === 123 /* '{' */) {
			braceDepth++;
			i++;
			continue;
		}
		if (c === 125 /* '}' */) {
			braceDepth = Math.max(0, braceDepth - 1);
			i++;
			continue;
		}
		const wStart = i;
		i += 6;
		if (
			braceDepth !== 0 ||
			(wStart > 0 &&
				isIdentPartCode(viewCharCodeAt(view, wStart - 1, winChunkIdx))) ||
			(i < len && isIdentPartCode(viewCharCodeAt(view, i, winChunkIdx)))
		) {
			continue;
		}
		const prevIdx = viewPrevNonWsIndexBefore(view, wStart, winChunkIdx);
		if (
			prevIdx >= 0 &&
			viewCharCodeAt(view, prevIdx, winChunkIdx) === 46 /* '.' */
		) {
			continue;
		}
		if (c === 105 /* 'i' */) {
			const afterWs = viewSkipWsAndComments(view, i, winChunkIdx);
			const nextCode =
				afterWs < len ? viewCharCodeAt(view, afterWs, winChunkIdx) : 0;
			if (nextCode === 39 || nextCode === 34) return true;
			if (
				nextCode !== 46 &&
				nextCode !== 40 &&
				viewFindImportFromClause(view, afterWs, winChunkIdx) !== null
			) {
				return true;
			}
		} else if (c === 101 /* 'e' */) {
			const afterWs = viewSkipWsAndComments(view, i, winChunkIdx);
			const rest = viewSlice(view, afterWs, afterWs + 32, winChunkIdx);
			const firstCode = viewCharCodeAt(view, afterWs, winChunkIdx);
			if (
				firstCode === 123 ||
				firstCode === 42 ||
				/^(?:default|const|let|var|class|function|async\s+function)\b/.test(
					rest,
				)
			) {
				return true;
			}
		}
	}
	return false;
}

function findImportFromClause(
	src: string,
	start: number,
): { fromStart: number; specLiteral: string; end: number } | null {
	const len = src.length;
	let i = start;
	let brace = 0;
	while (i < len) {
		const ch = src[i];
		if (ch === "'" || ch === '"') {
			i = readStringLiteralEnd(src, i);
			continue;
		}
		if (ch === '/' && src[i + 1] === '/') {
			while (i < len && src[i] !== '\n') i++;
			continue;
		}
		if (ch === '/' && src[i + 1] === '*') {
			i += 2;
			while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i++;
			if (i < len) i += 2;
			continue;
		}
		if (ch === '{') brace++;
		else if (ch === '}') brace = Math.max(0, brace - 1);
		else if (ch === ';' && brace === 0) return null;
		else if (brace === 0 && isIdentStart(ch)) {
			const wStart = i;
			i++;
			while (i < len && isIdentPart(src[i])) i++;
			const w = src.slice(wStart, i);
			if (w === 'from') {
				const specStart = skipWsAndComments(src, i);
				if (src[specStart] === "'" || src[specStart] === '"') {
					const specEnd = readStringLiteralEnd(src, specStart);
					let end = skipImportAttributes(src, specEnd);
					if (src[end] === ';') end++;
					return {
						fromStart: wStart,
						specLiteral: src.slice(specStart, specEnd),
						end,
					};
				}
			}
			continue;
		}
		i++;
	}
	return null;
}

function rewriteImportClause(
	clause: string,
	specLit: string,
	tmpVar: string,
): string {
	// import * as ns from 'spec' (including minified import*as ns from'spec')
	const nsOnly = /^\*\s*as\s+([A-Za-z_$][\w$]*)$/.exec(clause);
	if (nsOnly) {
		return `const ${nsOnly[1]} = await __import(${specLit});`;
	}
	// import { a, b as c } from 'spec'
	if (clause.startsWith('{') && clause.endsWith('}')) {
		const pairs = parseImportExportSpecifiers(clause.slice(1, -1));
		if (pairs.length === 0) {
			return `await __import(${specLit});`;
		}
		let destruct = '';
		for (let i = 0; i < pairs.length; i++) {
			const p = pairs[i];
			const part =
				p.imported === p.local ? p.local : `${p.imported}: ${p.local}`;
			destruct = i === 0 ? part : `${destruct}, ${part}`;
		}
		return `const { ${destruct} } = await __import(${specLit});`;
	}
	// import def, * as ns from 'spec' (including minified import def,*as ns from'spec')
	const defAndNs =
		/^([A-Za-z_$][\w$]*)\s*,\s*\*\s*as\s+([A-Za-z_$][\w$]*)$/.exec(clause);
	if (defAndNs) {
		return `const ${defAndNs[2]} = await __import(${specLit}); const ${defAndNs[1]} = ${defAndNs[2]}.default;`;
	}
	// import def, { a, b as c } from 'spec'
	const defAndNamed = /^([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*)\}$/.exec(clause);
	if (defAndNamed) {
		const pairs = parseImportExportSpecifiers(defAndNamed[2]);
		if (pairs.length === 0) {
			return `const ${defAndNamed[1]} = (await __import(${specLit})).default;`;
		}
		let destruct = '';
		for (let i = 0; i < pairs.length; i++) {
			const p = pairs[i];
			const part =
				p.imported === p.local ? p.local : `${p.imported}: ${p.local}`;
			destruct = i === 0 ? part : `${destruct}, ${part}`;
		}
		return `const ${tmpVar} = await __import(${specLit}); const ${defAndNamed[1]} = ${tmpVar}.default; const { ${destruct} } = ${tmpVar};`;
	}
	// import def from 'spec'
	if (isJsIdent(clause)) {
		return `const ${clause} = (await __import(${specLit})).default;`;
	}
	return `await __import(${specLit});`;
}

const MAX_PRELOADED_RESOURCES = 1024;
const MAX_PRELOADED_RESOURCE_BYTES = 24 * 1024 * 1024;
const RELEASE_CONSUMED_PRELOAD_BYTES_THRESHOLD = 16 * 1024;
const RENDER_GATE_MAX_WAIT_MS = 350;

export function computePreloadConcurrency(
	hardwareConcurrency?: number,
): number {
	const fallbackCores =
		typeof navigator !== 'undefined' &&
		typeof navigator.hardwareConcurrency === 'number' &&
		Number.isFinite(navigator.hardwareConcurrency) &&
		navigator.hardwareConcurrency > 0
			? navigator.hardwareConcurrency
			: 4;
	const cores =
		typeof hardwareConcurrency === 'number' &&
		Number.isFinite(hardwareConcurrency) &&
		hardwareConcurrency > 0
			? hardwareConcurrency
			: fallbackCores;
	return Math.max(16, Math.min(48, Math.floor(cores * 3)));
}

function applyPrecompiledWasmModules(msg: {
	lowerer?: unknown;
	scopedCss?: unknown;
	vdomCore?: unknown;
	js2wasm?: unknown;
}): void {
	if (
		typeof WebAssembly === 'undefined' ||
		typeof WebAssembly.Module !== 'function'
	) {
		return;
	}
	if (
		msg.lowerer instanceof WebAssembly.Module &&
		!isCompartmentLowererWasmReady()
	) {
		try {
			initCompartmentLowererWasm(msg.lowerer);
		} catch {
			// Keep existing loader fallback.
		}
	}
	if (msg.scopedCss instanceof WebAssembly.Module) {
		try {
			initScopedCssWasm(msg.scopedCss);
		} catch {
			// Keep existing loader fallback.
		}
	}
	if (msg.vdomCore instanceof WebAssembly.Module) {
		try {
			initVdomCoreWasm(msg.vdomCore);
		} catch {
			// Keep existing loader fallback.
		}
	}
	if (
		msg.js2wasm instanceof WebAssembly.Module ||
		msg.js2wasm instanceof Uint8Array
	) {
		try {
			initJs2Wasm(msg.js2wasm);
		} catch {
			// Keep existing loader fallback.
		}
	}
}

function wrapCssWithMedia(cssText: string, mediaAttr: string): string {
	const media = mediaAttr.trim();
	if (
		!media ||
		(media.length === 3 && (media === 'all' || media.toLowerCase() === 'all'))
	)
		return cssText;
	return `@media ${media} {\n${cssText}\n}`;
}

function parseCssImportPrelude(rawPrelude: string): {
	layer: string | null;
	supports: string | null;
	media: string;
} {
	let rest = rawPrelude.trim();
	let layer: string | null = null;
	let supports: string | null = null;

	const layerFnMatch = /^layer\s*\(([^)]*)\)/i.exec(rest);
	if (layerFnMatch) {
		layer = layerFnMatch[1].trim();
		rest = rest.slice(layerFnMatch[0].length).trim();
	} else {
		const layerBareMatch = /^layer(?:\s+|$)/i.exec(rest);
		if (layerBareMatch) {
			layer = '';
			rest = rest.slice(layerBareMatch[0].length).trim();
		}
	}

	if (
		rest.length >= 9 &&
		(rest.charCodeAt(0) | 32) === 115 &&
		CSS_IMPORT_SUPPORTS_RE.test(rest)
	) {
		const openIdx = rest.indexOf('(');
		let depth = 0;
		let closeIdx = -1;
		for (let i = openIdx; i < rest.length; i++) {
			if (rest[i] === '(') depth++;
			else if (rest[i] === ')') {
				depth--;
				if (depth === 0) {
					closeIdx = i;
					break;
				}
			}
		}
		if (closeIdx > openIdx) {
			supports = rest.slice(openIdx, closeIdx + 1).trim();
			rest = rest.slice(closeIdx + 1).trim();
		}
	}

	return { layer, supports, media: rest };
}

class VirtualMediaQueryList extends VirtualEventTarget {
	readonly media: string;
	private readonly _evaluate: (q: string) => boolean;
	private _onchange: ((ev: unknown) => void) | null = null;
	private readonly _legacyListeners = new Map<
		(ev: unknown) => void,
		(ev: VirtualEvent) => void
	>();

	constructor(media: string, evaluate: (q: string) => boolean) {
		super();
		this.media = media;
		this._evaluate = evaluate;
	}

	get matches(): boolean {
		return this._evaluate(this.media);
	}

	get onchange(): ((ev: unknown) => void) | null {
		return this._onchange;
	}

	set onchange(fn: ((ev: unknown) => void) | null) {
		if (this._onchange) {
			this.removeEventListener('change', this._onchange);
		}
		this._onchange = typeof fn === 'function' ? fn : null;
		if (this._onchange) {
			this.addEventListener('change', this._onchange);
		}
	}

	addListener(fn: unknown): void {
		if (typeof fn !== 'function') return;
		const cb = fn as (ev: unknown) => void;
		if (this._legacyListeners.has(cb)) return;
		this._legacyListeners.set(cb, cb);
		this.addEventListener('change', cb);
	}

	removeListener(fn: unknown): void {
		if (typeof fn !== 'function') return;
		const cb = fn as (ev: unknown) => void;
		const wrapped = this._legacyListeners.get(cb);
		if (!wrapped) return;
		this._legacyListeners.delete(cb);
		this.removeEventListener('change', wrapped);
	}
}
Object.defineProperty(VirtualMediaQueryList.prototype, Symbol.toStringTag, {
	value: 'MediaQueryList',
	configurable: true,
});

function isMutatingArrayMethod(prop: string): boolean {
	return (
		prop === 'push' ||
		prop === 'pop' ||
		prop === 'shift' ||
		prop === 'unshift' ||
		prop === 'splice' ||
		prop === 'sort' ||
		prop === 'reverse' ||
		prop === 'fill' ||
		prop === 'copyWithin'
	);
}

function createObservableAdoptedStyleSheets(
	initial: unknown[],
	onMutate: () => void,
): unknown[] {
	const backing = initial.slice();
	return new Proxy(backing, {
		get(target, prop, receiver) {
			if (typeof prop === 'string' && isMutatingArrayMethod(prop)) {
				const orig = Reflect.get(target, prop, target);
				if (typeof orig === 'function') {
					return (...args: unknown[]) => {
						const res = (orig as (...a: unknown[]) => unknown).apply(
							target,
							args,
						);
						onMutate();
						return res;
					};
				}
			}
			return Reflect.get(target, prop, receiver);
		},
		set(target, prop, value, receiver) {
			const ok = Reflect.set(target, prop, value, receiver);
			if (ok) {
				let isMut = prop === 'length';
				if (!isMut && typeof prop === 'string' && prop.length > 0) {
					isMut = true;
					for (let i = 0; i < prop.length; i++) {
						const c = prop.charCodeAt(i);
						if (c < 48 || c > 57) {
							isMut = false;
							break;
						}
					}
				}
				if (isMut) onMutate();
			}
			return ok;
		},
		deleteProperty(target, prop) {
			const ok = Reflect.deleteProperty(target, prop);
			if (ok) onMutate();
			return ok;
		},
	});
}

function toSheetArray(value: unknown): unknown[] {
	if (
		value &&
		typeof value === 'object' &&
		typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] ===
			'function'
	) {
		return Array.from(value as Iterable<unknown>);
	}
	return [];
}

const CHROME_WEB_STORE_ORIGIN = 'https://chromewebstore.google.com';
const CSS_IMPORT_RULE_RE =
	/@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)|"([^"]+)"|'([^']+)')([^;]*);/gi;
const CSS_URL_RE = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gi;

function isStylesheetLink(el: VirtualElement): boolean {
	if (el.localName !== 'link') return false;
	const rel = el.getAttribute('rel');
	if (!rel || rel.length < 10) return false;
	if (rel === 'stylesheet') return true;
	const lower = rel.toLowerCase().trim();
	if (lower === 'stylesheet') return true;
	return hasRelToken(lower, 'stylesheet');
}

const SPEC_ESC_SQ_RE = /\\'/g;
const SPEC_ESC_DQ_RE = /"/g;
const CSS_WS_CHAR_RE = /\s/;

function hasRelToken(lower: string, token: string): boolean {
	const tlen = token.length;
	let at = lower.indexOf(token);
	while (at !== -1) {
		const b = at === 0 ? 32 : lower.charCodeAt(at - 1);
		const beforeOk =
			b === 32 ||
			(b >= 9 && b <= 13) ||
			(b > 127 && CSS_WS_CHAR_RE.test(lower[at - 1]));
		const end = at + tlen;
		const a = end === lower.length ? 32 : lower.charCodeAt(end);
		const afterOk =
			a === 32 ||
			(a >= 9 && a <= 13) ||
			(a > 127 && CSS_WS_CHAR_RE.test(lower[end]));
		if (beforeOk && afterOk) return true;
		at = lower.indexOf(token, at + 1);
	}
	return false;
}

function safeCssBaseCommentUrl(url: string): string {
	let idx = url.indexOf('*/');
	if (idx === -1) return url;
	let out = '';
	let last = 0;
	while (idx !== -1) {
		out += url.slice(last, idx) + '%2A/';
		last = idx + 2;
		idx = url.indexOf('*/', last);
	}
	return out + url.slice(last);
}

function getPreloadLinkKind(
	el: VirtualElement,
): 'script' | 'stylesheet' | null {
	if (el.localName !== 'link') return null;
	const rel = el.getAttribute('rel');
	if (!rel || rel.length < 7 || rel === 'stylesheet') return null;
	if (rel === 'modulepreload') return 'script';
	if (rel === 'preload') {
		const asAttr = (el.getAttribute('as') ?? '').toLowerCase().trim();
		if (asAttr === 'script') return 'script';
		if (asAttr === 'style') return 'stylesheet';
		return null;
	}
	const lower = rel.toLowerCase().trim();
	if (!lower.includes('preload')) return null;
	if (lower === 'modulepreload') return 'script';
	if (lower === 'preload') {
		const asAttr = (el.getAttribute('as') ?? '').toLowerCase().trim();
		if (asAttr === 'script') return 'script';
		if (asAttr === 'style') return 'stylesheet';
		return null;
	}
	if (hasRelToken(lower, 'modulepreload')) return 'script';
	if (hasRelToken(lower, 'preload')) {
		const asAttr = (el.getAttribute('as') ?? '').toLowerCase().trim();
		if (asAttr === 'script') return 'script';
		if (asAttr === 'style') return 'stylesheet';
	}
	return null;
}

const JSONP_PATH_RE = /\/(?:complete\/s|autosuggest)|\/suggest(?:[?#]|$)/i;
const JSONP_QUERY_RE = /[?&](?:callback|jsonp|cb|q)(?:[=&#]|$)/i;
const EMPTY_WIDGET_PORTS: WidgetPortLike[] = [];

const CSS_URL_HINT_RE = /url\(/i;
const CSS_ABS_URL_SCHEME_RE = /^(?:data:|blob:|https?:|about:|javascript:)/i;

function rewriteRelativeCssUrls(cssText: string, baseUrl: string): string {
	if (cssText.indexOf('(') === -1 || !CSS_URL_HINT_RE.test(cssText)) {
		return cssText;
	}
	return cssText.replace(
		CSS_URL_RE,
		(
			match,
			dq: string | undefined,
			sq: string | undefined,
			bare: string | undefined,
		) => {
			const raw = (dq ?? sq ?? bare ?? '').trim();
			if (
				!raw ||
				raw.charCodeAt(0) === 35 ||
				(raw.indexOf(':') !== -1 && CSS_ABS_URL_SCHEME_RE.test(raw))
			) {
				return match;
			}
			const abs = resolveUrlAgainst(raw, baseUrl);
			let dqIdx = abs.indexOf('"');
			if (dqIdx === -1) return `url("${abs}")`;
			let esc = '';
			let last = 0;
			while (dqIdx !== -1) {
				esc += abs.slice(last, dqIdx) + '\\"';
				last = dqIdx + 1;
				dqIdx = abs.indexOf('"', last);
			}
			return `url("${esc}${abs.slice(last)}")`;
		},
	);
}

function resolveUrlAgainst(raw: string, baseUrl: string): string {
	const fast = fastRootRelativeWorkerUrl(raw, baseUrl);
	if (fast !== null) return fast;
	try {
		return new URL(raw, baseUrl).href;
	} catch {
		return raw;
	}
}

function findClosestElement(
	node: VirtualNode | null,
	tagName: string,
): VirtualElement | null {
	let cur: VirtualNode | null = node;
	while (cur) {
		if (cur instanceof VirtualElement && cur.localName === tagName) {
			return cur;
		}
		cur = cur.parentNode;
	}
	return null;
}

function findClosestAnchorWithHref(
	node: VirtualNode | null,
): VirtualElement | null {
	let cur: VirtualNode | null = node;
	while (cur) {
		if (
			cur instanceof VirtualElement &&
			cur.localName === 'a' &&
			cur.hasAttribute('href')
		) {
			return cur;
		}
		cur = cur.parentNode;
	}
	return null;
}

function isControlWs(c: number): boolean {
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

function isSubmitOrImage(
	raw: string,
	allowEmptyOrSubmitOnly: boolean,
): boolean {
	let s = 0;
	let e = raw.length;
	while (s < e && isControlWs(raw.charCodeAt(s))) s++;
	while (e > s && isControlWs(raw.charCodeAt(e - 1))) e--;
	const n = e - s;
	if (n === 0) return allowEmptyOrSubmitOnly;
	if (n === 6) {
		return (
			(raw.charCodeAt(s) | 32) === 115 &&
			(raw.charCodeAt(s + 1) | 32) === 117 &&
			(raw.charCodeAt(s + 2) | 32) === 98 &&
			(raw.charCodeAt(s + 3) | 32) === 109 &&
			(raw.charCodeAt(s + 4) | 32) === 105 &&
			(raw.charCodeAt(s + 5) | 32) === 116
		);
	}
	if (!allowEmptyOrSubmitOnly && n === 5) {
		return (
			(raw.charCodeAt(s) | 32) === 105 &&
			(raw.charCodeAt(s + 1) | 32) === 109 &&
			(raw.charCodeAt(s + 2) | 32) === 97 &&
			(raw.charCodeAt(s + 3) | 32) === 103 &&
			(raw.charCodeAt(s + 4) | 32) === 101
		);
	}
	return false;
}

function findSubmitControl(node: VirtualNode | null): VirtualElement | null {
	let cur: VirtualNode | null = node;
	while (cur) {
		if (cur instanceof VirtualElement) {
			if (cur.localName === 'button') {
				const raw = cur.getAttribute('type');
				if (raw === null || isSubmitOrImage(raw, true)) return cur;
				return null;
			}
			if (cur.localName === 'input') {
				const raw = cur.getAttribute('type');
				if (raw !== null && isSubmitOrImage(raw, false)) return cur;
				return null;
			}
		}
		cur = cur.parentNode;
	}
	return null;
}

function findFormOwnerForControl(
	el: VirtualElement,
	doc: VirtualDocument | null,
): VirtualElement | null {
	const formAttr = (el.getAttribute('form') ?? '').trim();
	if (formAttr && doc) {
		const byId = doc.getElementById(formAttr);
		if (byId && byId.localName === 'form') return byId;
		return null;
	}
	return findClosestElement(el, 'form');
}

function isFormControlDisabled(el: VirtualElement): boolean {
	if (el.hasAttribute('disabled')) return true;
	const disabledProp = (el as unknown as { disabled?: boolean }).disabled;
	if (disabledProp === true) return true;
	let prev: VirtualElement = el;
	let cur = el.parentElement;
	while (cur) {
		if (cur.localName === 'fieldset' && cur.hasAttribute('disabled')) {
			let firstLegend: VirtualElement | null = null;
			for (let i = 0; i < cur.childNodes.length; i++) {
				const child = cur.childNodes[i];
				if (child instanceof VirtualElement && child.localName === 'legend') {
					firstLegend = child;
					break;
				}
			}
			if (!firstLegend || prev !== firstLegend) {
				return true;
			}
		}
		prev = cur;
		cur = cur.parentElement;
	}
	return false;
}

function isInsideDatalist(el: VirtualElement): boolean {
	let cur = el.parentElement;
	while (cur) {
		if (cur.localName === 'datalist') return true;
		cur = cur.parentElement;
	}
	return false;
}

function isSameDocumentHashLink(
	rawHref: string,
	resolvedHref: string,
	currentUrl: string,
): boolean {
	if (rawHref.startsWith('#')) return true;
	if (!rawHref.includes('#')) return false;
	const fastNext = fastHttpStripHash(resolvedHref);
	const fastCur = fastHttpStripHash(currentUrl);
	if (fastNext !== null && fastCur !== null) {
		if (fastNext === fastCur) return true;
		if (!fastNext.endsWith('?') && !fastCur.endsWith('?')) return false;
	}
	try {
		const nextU = new URL(resolvedHref);
		const curU = new URL(currentUrl);
		return (
			nextU.origin === curU.origin &&
			nextU.pathname === curU.pathname &&
			nextU.search === curU.search
		);
	} catch {
		return false;
	}
}

function legacyKeyCodeOf(key: string): number | undefined {
	switch (key) {
		case 'Backspace':
			return 8;
		case 'Tab':
			return 9;
		case 'Enter':
			return 13;
		case 'Shift':
			return 16;
		case 'Control':
			return 17;
		case 'Alt':
			return 18;
		case 'Pause':
			return 19;
		case 'CapsLock':
			return 20;
		case 'Escape':
		case 'Esc':
			return 27;
		case ' ':
		case 'Spacebar':
			return 32;
		case 'PageUp':
			return 33;
		case 'PageDown':
			return 34;
		case 'End':
			return 35;
		case 'Home':
			return 36;
		case 'ArrowLeft':
		case 'Left':
			return 37;
		case 'ArrowUp':
		case 'Up':
			return 38;
		case 'ArrowRight':
		case 'Right':
			return 39;
		case 'ArrowDown':
		case 'Down':
			return 40;
		case 'Insert':
			return 45;
		case 'Delete':
		case 'Del':
			return 46;
		case 'Meta':
			return 91;
		default:
			return undefined;
	}
}

function deriveLegacyKeyCode(
	key: string | undefined,
	code: string | undefined,
): number {
	if (key) {
		if (key.length === 1) {
			const c = key.charCodeAt(0);
			if (c === 32) return 32;
			if (c >= 97 && c <= 122) return c - 32;
			if (c >= 65 && c <= 90) return c;
			if (c >= 48 && c <= 57) return c;
		}
		const legacy = legacyKeyCodeOf(key);
		if (legacy !== undefined) {
			return legacy;
		}
	}
	if (code) {
		if (code === 'Enter' || code === 'NumpadEnter') return 13;
		if (code === 'Space') return 32;
		if (code === 'Escape') return 27;
		if (code === 'Tab') return 9;
		if (code === 'Backspace') return 8;
		if (code.length === 4 && code.startsWith('Key')) {
			const c = code.charCodeAt(3);
			if (c >= 65 && c <= 90) return c;
		}
		if (code.length === 6 && code.startsWith('Digit')) {
			const c = code.charCodeAt(5);
			if (c >= 48 && c <= 57) return c;
		}
	}
	return 0;
}

function collectOptionElements(selectEl: VirtualElement): VirtualElement[] {
	const opts: VirtualElement[] = [];
	const scan = (n: VirtualNode): void => {
		if (n instanceof VirtualElement && n.localName === 'option') {
			opts.push(n);
			return;
		}
		for (let i = 0; i < n.childNodes.length; i++) {
			scan(n.childNodes[i]);
		}
	};
	scan(selectEl);
	return opts;
}

function isOptionDisabled(opt: VirtualElement): boolean {
	if (opt.hasAttribute('disabled')) return true;
	const disabledProp = (opt as unknown as { disabled?: boolean }).disabled;
	if (disabledProp === true) return true;
	const parent = opt.parentElement;
	return Boolean(
		parent &&
		parent.localName === 'optgroup' &&
		parent.hasAttribute('disabled'),
	);
}

function readOptionValue(opt: VirtualElement): string {
	const liveVal = (opt as unknown as { value?: string }).value;
	if (typeof liveVal === 'string') return liveVal;
	const attrVal = opt.getAttribute('value');
	if (attrVal !== null) return attrVal;
	return opt.textContent.trim();
}

function eqTrimmedAsciiLower(raw: string, lower: string): boolean {
	let s = 0;
	let e = raw.length;
	while (s < e && isControlWs(raw.charCodeAt(s))) s++;
	while (e > s && isControlWs(raw.charCodeAt(e - 1))) e--;
	const len = lower.length;
	if (e - s !== len) return false;
	for (let i = 0; i < len; i++) {
		const c = raw.charCodeAt(s + i);
		const tc = lower.charCodeAt(i);
		if (c !== tc && (c < 65 || c > 90 || c + 32 !== tc)) return false;
	}
	return true;
}

function isNonBlockingMedia(media: string): boolean {
	let s = 0;
	let e = media.length;
	while (s < e && isControlWs(media.charCodeAt(s))) s++;
	while (e > s && isControlWs(media.charCodeAt(e - 1))) e--;
	const n = e - s;
	if (n === 5) {
		const c0 = media.charCodeAt(s);
		if (c0 !== 112 && c0 !== 80) return false;
		return (
			(media.charCodeAt(s + 1) | 32) === 114 &&
			(media.charCodeAt(s + 2) | 32) === 105 &&
			(media.charCodeAt(s + 3) | 32) === 110 &&
			(media.charCodeAt(s + 4) | 32) === 116
		);
	}
	if (n === 6) {
		return (
			(media.charCodeAt(s) | 32) === 115 &&
			(media.charCodeAt(s + 1) | 32) === 112 &&
			(media.charCodeAt(s + 2) | 32) === 101 &&
			(media.charCodeAt(s + 3) | 32) === 101 &&
			(media.charCodeAt(s + 4) | 32) === 99 &&
			(media.charCodeAt(s + 5) | 32) === 104
		);
	}
	if (n === 7) {
		return (
			(media.charCodeAt(s) | 32) === 110 &&
			(media.charCodeAt(s + 1) | 32) === 111 &&
			(media.charCodeAt(s + 2) | 32) === 116 &&
			media.charCodeAt(s + 3) === 32 &&
			(media.charCodeAt(s + 4) | 32) === 97 &&
			(media.charCodeAt(s + 5) | 32) === 108 &&
			(media.charCodeAt(s + 6) | 32) === 108
		);
	}
	return false;
}

function isSearchTextArea(el: VirtualElement): boolean {
	if (el.localName !== 'textarea') return false;
	const rows = el.getAttribute('rows');
	if (rows !== null && eqTrimmedAsciiLower(rows, '1')) return true;
	const role = el.getAttribute('role');
	if (
		role !== null &&
		(eqTrimmedAsciiLower(role, 'combobox') ||
			eqTrimmedAsciiLower(role, 'searchbox'))
	)
		return true;
	const enterKeyHint = el.getAttribute('enterkeyhint');
	if (
		enterKeyHint !== null &&
		(eqTrimmedAsciiLower(enterKeyHint, 'search') ||
			eqTrimmedAsciiLower(enterKeyHint, 'go') ||
			eqTrimmedAsciiLower(enterKeyHint, 'send'))
	)
		return true;
	const name = el.getAttribute('name');
	if (name !== null && eqTrimmedAsciiLower(name, 'q')) return true;
	const id = el.getAttribute('id');
	if (id !== null && eqTrimmedAsciiLower(id, 'sb_form_q')) return true;
	const type = el.getAttribute('type');
	if (type !== null && eqTrimmedAsciiLower(type, 'search')) return true;
	return false;
}

function collectFormParams(
	form: VirtualElement,
	submitter?: VirtualElement | null,
): URLSearchParams {
	const params = new URLSearchParams();
	const doc = form.ownerDocument;
	let root: VirtualNode = form;
	while (root.parentNode) {
		root = root.parentNode;
	}
	const walk = (node: VirtualNode): void => {
		if (node instanceof VirtualElement) {
			const tag = node.localName;
			if (
				(tag === 'input' ||
					tag === 'select' ||
					tag === 'textarea' ||
					tag === 'button') &&
				findFormOwnerForControl(node, doc) === form &&
				!isFormControlDisabled(node) &&
				!isInsideDatalist(node)
			) {
				const name = node.getAttribute('name') ?? '';
				if (tag === 'input') {
					const rawType = node.getAttribute('type');
					let type: string;
					if (rawType === null) {
						type = 'text';
					} else {
						switch (rawType) {
							case 'text':
							case 'hidden':
							case 'email':
							case 'password':
							case 'search':
							case 'url':
							case 'tel':
							case 'number':
							case 'checkbox':
							case 'radio':
							case 'submit':
							case 'button':
							case 'reset':
							case 'image':
							case 'file':
							case 'date':
							case 'range':
							case 'color':
							case 'time':
							case 'month':
							case 'week':
							case 'datetime-local':
								type = rawType;
								break;
							default:
								type = rawType.trim().toLowerCase();
								break;
						}
					}
					if (type === 'image') {
						if (node === submitter) {
							params.append(name ? `${name}.x` : 'x', '0');
							params.append(name ? `${name}.y` : 'y', '0');
						}
					} else if (
						type === 'submit' ||
						type === 'button' ||
						type === 'reset'
					) {
						if (node === submitter && name) {
							const rawVal =
								(node as unknown as { value?: string }).value ??
								node.getAttribute('value') ??
								'';
							params.append(name, String(rawVal));
						}
					} else if (name) {
						if (type === 'checkbox' || type === 'radio') {
							const checkedProp = (node as unknown as { checked?: boolean })
								.checked;
							const isChecked =
								typeof checkedProp === 'boolean'
									? checkedProp
									: node.hasAttribute('checked');
							if (isChecked) {
								const liveVal = (node as unknown as { value?: string }).value;
								const rawVal =
									typeof liveVal === 'string'
										? liveVal
										: (node.getAttribute('value') ?? 'on');
								params.append(name, String(rawVal));
							}
						} else {
							const liveVal = (node as unknown as { value?: string }).value;
							const rawVal =
								typeof liveVal === 'string'
									? liveVal
									: (node.getAttribute('value') ?? '');
							params.append(name, String(rawVal));
						}
					}
				} else if (tag === 'textarea') {
					if (name) {
						const liveVal = (node as unknown as { value?: string }).value;
						const rawVal =
							typeof liveVal === 'string' ? liveVal : node.textContent;
						params.append(name, String(rawVal));
					}
				} else if (tag === 'select') {
					if (name) {
						const multiple = node.hasAttribute('multiple');
						const opts = collectOptionElements(node);
						let emitted = false;
						for (let i = 0; i < opts.length; i++) {
							const opt = opts[i];
							if (isOptionDisabled(opt)) continue;
							const selProp = (opt as unknown as { selected?: boolean })
								.selected;
							const isSelected =
								typeof selProp === 'boolean'
									? selProp
									: opt.hasAttribute('selected');
							if (isSelected) {
								params.append(name, readOptionValue(opt));
								emitted = true;
								if (!multiple) break;
							}
						}
						if (!multiple && !emitted) {
							const liveVal = (node as unknown as { value?: string }).value;
							if (typeof liveVal === 'string' && liveVal !== '') {
								params.append(name, liveVal);
							} else {
								for (let i = 0; i < opts.length; i++) {
									if (!isOptionDisabled(opts[i])) {
										params.append(name, readOptionValue(opts[i]));
										break;
									}
								}
							}
						}
					}
				} else if (tag === 'button') {
					const rawType = node.getAttribute('type');
					let type: string;
					if (rawType === null) {
						type = 'submit';
					} else if (
						rawType === '' ||
						rawType === 'submit' ||
						rawType === 'button' ||
						rawType === 'reset'
					) {
						type = rawType;
					} else {
						type = rawType.trim().toLowerCase();
					}
					if (
						(type === '' || type === 'submit') &&
						node === submitter &&
						name
					) {
						const rawVal =
							node.getAttribute('value') ??
							(node as unknown as { value?: string }).value ??
							'';
						params.append(name, String(rawVal));
					}
				}
			}
		}
		for (let i = 0; i < node.childNodes.length; i++) {
			walk(node.childNodes[i]);
		}
	};
	walk(root);
	return params;
}

function sanitizeEvalResult(val: unknown): unknown {
	if (val === null || val === undefined) return val;
	const t = typeof val;
	if (t === 'function' || t === 'symbol') return undefined;
	if (t !== 'object') return val;
	if (val instanceof VirtualNode) {
		return { nodeId: val.nodeId, nodeName: val.nodeName };
	}
	return val;
}

const dialogDecoder = new TextDecoder();
let sharedWorkerEncoder: TextEncoder | null = null;
function getWorkerTextEncoder(): TextEncoder {
	if (!sharedWorkerEncoder) sharedWorkerEncoder = new TextEncoder();
	return sharedWorkerEncoder;
}
let cachedCanAtomicsWait: boolean | null = null;

function isSharedArrayBuffer(val: unknown): val is SharedArrayBuffer {
	return (
		typeof SharedArrayBuffer === 'function' && val instanceof SharedArrayBuffer
	);
}

function canAtomicsWait(): boolean {
	if (cachedCanAtomicsWait !== null) return cachedCanAtomicsWait;
	if (
		typeof SharedArrayBuffer !== 'function' ||
		typeof Atomics !== 'object' ||
		typeof Atomics.wait !== 'function'
	) {
		cachedCanAtomicsWait = false;
		return false;
	}
	try {
		const probe = new Int32Array(new SharedArrayBuffer(4));
		Atomics.wait(probe, 0, 1, 0);
		cachedCanAtomicsWait = true;
	} catch {
		cachedCanAtomicsWait = false;
	}
	return cachedCanAtomicsWait;
}

function isMouseEventType(type: string): boolean {
	return (
		type === 'click' ||
		type === 'auxclick' ||
		type === 'dblclick' ||
		type === 'mousedown' ||
		type === 'mouseup' ||
		type === 'mousemove' ||
		type === 'mouseenter' ||
		type === 'mouseleave' ||
		type === 'mouseover' ||
		type === 'mouseout' ||
		type === 'contextmenu'
	);
}

function isPointerEventType(type: string): boolean {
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

const isKeyEventType = (type: string): boolean =>
	type === 'keydown' || type === 'keyup' || type === 'keypress';
const isCompositionEventType = (type: string): boolean =>
	type === 'compositionstart' ||
	type === 'compositionupdate' ||
	type === 'compositionend';
const isFocusEventType = (type: string): boolean =>
	type === 'focus' ||
	type === 'blur' ||
	type === 'focusin' ||
	type === 'focusout';
function isDragEventType(type: string): boolean {
	return (
		type === 'drag' ||
		type === 'dragstart' ||
		type === 'dragend' ||
		type === 'dragenter' ||
		type === 'dragover' ||
		type === 'dragleave' ||
		type === 'drop'
	);
}
const isClipboardEventType = (type: string): boolean =>
	type === 'copy' || type === 'cut' || type === 'paste';
const isTransitionEventType = (type: string): boolean =>
	type === 'transitionrun' ||
	type === 'transitionstart' ||
	type === 'transitionend' ||
	type === 'transitioncancel';
const isAnimationEventType = (type: string): boolean =>
	type === 'animationstart' ||
	type === 'animationiteration' ||
	type === 'animationend' ||
	type === 'animationcancel';
const isToggleEventType = (type: string): boolean =>
	type === 'beforetoggle' || type === 'toggle';

function buildTrustedDomEvent(
	ev: ForwardedViewportEvent & Record<string, unknown>,
	view: unknown | null,
	relatedTarget: VirtualNode | null = null,
): VirtualEvent {
	const type = ev.type;
	const isEnterLeave =
		type === 'mouseenter' ||
		type === 'mouseleave' ||
		type === 'pointerenter' ||
		type === 'pointerleave';
	const bubbles = isEnterLeave ? false : Boolean(ev.bubbles);
	const cancelable = isEnterLeave ? false : Boolean(ev.cancelable);
	const composed = typeof ev.composed === 'boolean' ? ev.composed : true;
	const ctrlKey = typeof ev.ctrlKey === 'boolean' ? ev.ctrlKey : undefined;
	const shiftKey = typeof ev.shiftKey === 'boolean' ? ev.shiftKey : undefined;
	const altKey = typeof ev.altKey === 'boolean' ? ev.altKey : undefined;
	const metaKey = typeof ev.metaKey === 'boolean' ? ev.metaKey : undefined;
	const clientX = typeof ev.clientX === 'number' ? ev.clientX : undefined;
	const clientY = typeof ev.clientY === 'number' ? ev.clientY : undefined;
	const screenX = typeof ev.screenX === 'number' ? ev.screenX : undefined;
	const screenY = typeof ev.screenY === 'number' ? ev.screenY : undefined;
	const pageX = typeof ev.pageX === 'number' ? ev.pageX : undefined;
	const pageY = typeof ev.pageY === 'number' ? ev.pageY : undefined;
	const offsetX = typeof ev.offsetX === 'number' ? ev.offsetX : undefined;
	const offsetY = typeof ev.offsetY === 'number' ? ev.offsetY : undefined;
	const movementX = typeof ev.movementX === 'number' ? ev.movementX : undefined;
	const movementY = typeof ev.movementY === 'number' ? ev.movementY : undefined;
	const button = typeof ev.button === 'number' ? ev.button : undefined;
	const buttons = typeof ev.buttons === 'number' ? ev.buttons : undefined;
	const which =
		typeof ev.which === 'number'
			? ev.which
			: typeof ev.button === 'number'
				? ev.button + 1
				: 0;
	const key = typeof ev.key === 'string' ? ev.key : undefined;
	const code = typeof ev.code === 'string' ? ev.code : undefined;

	let event: VirtualEvent;
	if (type === 'wheel') {
		event = new VirtualWheelEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			clientX,
			clientY,
			screenX,
			screenY,
			pageX,
			pageY,
			movementX,
			movementY,
			button,
			buttons,
			which,
			ctrlKey,
			shiftKey,
			altKey,
			metaKey,
			deltaX: typeof ev.deltaX === 'number' ? ev.deltaX : undefined,
			deltaY: typeof ev.deltaY === 'number' ? ev.deltaY : undefined,
			deltaZ: typeof ev.deltaZ === 'number' ? ev.deltaZ : undefined,
			deltaMode: typeof ev.deltaMode === 'number' ? ev.deltaMode : undefined,
		});
	} else if (isPointerEventType(type)) {
		event = new VirtualPointerEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			relatedTarget,
			clientX,
			clientY,
			screenX,
			screenY,
			pageX,
			pageY,
			offsetX,
			offsetY,
			movementX,
			movementY,
			button,
			buttons,
			which,
			ctrlKey,
			shiftKey,
			altKey,
			metaKey,
			pointerId: typeof ev.pointerId === 'number' ? ev.pointerId : 1,
			pointerType:
				typeof ev.pointerType === 'string' ? ev.pointerType : 'mouse',
			pressure:
				typeof ev.pressure === 'number'
					? ev.pressure
					: buttons && buttons > 0
						? 0.5
						: 0,
			width: typeof ev.width === 'number' ? ev.width : 1,
			height: typeof ev.height === 'number' ? ev.height : 1,
			isPrimary: typeof ev.isPrimary === 'boolean' ? ev.isPrimary : true,
			tiltX: typeof ev.tiltX === 'number' ? ev.tiltX : 0,
			tiltY: typeof ev.tiltY === 'number' ? ev.tiltY : 0,
			twist: typeof ev.twist === 'number' ? ev.twist : 0,
		});
	} else if (isDragEventType(type)) {
		const dt = new BridgeDataTransfer();
		if (typeof ev.data === 'string' && ev.data.length > 0) {
			dt.setData('text/plain', ev.data);
		}
		event = new BridgeDragEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			clientX,
			clientY,
			screenX,
			screenY,
			pageX,
			pageY,
			movementX,
			movementY,
			button,
			buttons,
			which,
			ctrlKey,
			shiftKey,
			altKey,
			metaKey,
			dataTransfer: dt,
		});
	} else if (isClipboardEventType(type)) {
		const dt = new BridgeDataTransfer();
		if (typeof ev.data === 'string' && ev.data.length > 0) {
			dt.setData('text/plain', ev.data);
		}
		event = new BridgeClipboardEvent(type, {
			bubbles,
			cancelable,
			composed,
			clipboardData: dt,
		});
	} else if (isMouseEventType(type)) {
		event = new VirtualMouseEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			relatedTarget,
			detail:
				typeof ev.detail === 'number'
					? ev.detail
					: type === 'click'
						? 1
						: type === 'dblclick'
							? 2
							: 0,
			clientX,
			clientY,
			screenX,
			screenY,
			pageX,
			pageY,
			offsetX,
			offsetY,
			movementX,
			movementY,
			button,
			buttons,
			which,
			ctrlKey,
			shiftKey,
			altKey,
			metaKey,
		});
	} else if (isKeyEventType(type)) {
		const explicitKeyCode =
			typeof ev.keyCode === 'number' && ev.keyCode > 0 ? ev.keyCode : undefined;
		const explicitWhich =
			typeof ev.which === 'number' && ev.which > 0 ? ev.which : undefined;
		const explicitCharCode =
			typeof ev.charCode === 'number' && ev.charCode > 0
				? ev.charCode
				: undefined;
		const resolvedKeyCode =
			explicitKeyCode ?? explicitWhich ?? deriveLegacyKeyCode(key, code);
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
		event = new VirtualKeyboardEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			key,
			code,
			location: typeof ev.location === 'number' ? ev.location : undefined,
			repeat: typeof ev.repeat === 'boolean' ? ev.repeat : undefined,
			isComposing:
				typeof ev.isComposing === 'boolean' ? ev.isComposing : undefined,
			ctrlKey,
			shiftKey,
			altKey,
			metaKey,
			keyCode: resolvedKeyCode,
			charCode: resolvedCharCode,
			which: resolvedWhich,
		});
	} else if (type === 'input' || type === 'beforeinput') {
		event = new VirtualInputEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			data:
				ev.data !== undefined
					? (ev.data as string | null)
					: ev.inputType === undefined && ev.value !== undefined
						? ev.value
						: null,
			inputType: typeof ev.inputType === 'string' ? ev.inputType : 'insertText',
			isComposing: typeof ev.isComposing === 'boolean' ? ev.isComposing : false,
		});
	} else if (isCompositionEventType(type)) {
		const compEvent = new VirtualUIEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
		});
		(compEvent as unknown as { data: string }).data =
			typeof ev.data === 'string' ? ev.data : '';
		event = compEvent;
	} else if (isFocusEventType(type)) {
		event = new VirtualFocusEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			relatedTarget,
		});
	} else if (isTransitionEventType(type)) {
		event = new BridgeTransitionEvent(type, {
			bubbles,
			cancelable,
			composed,
			propertyName: typeof ev.propertyName === 'string' ? ev.propertyName : '',
			elapsedTime:
				typeof ev.elapsedTime === 'number' && Number.isFinite(ev.elapsedTime)
					? ev.elapsedTime
					: 0,
			pseudoElement:
				typeof ev.pseudoElement === 'string' ? ev.pseudoElement : '',
		});
	} else if (isAnimationEventType(type)) {
		event = new BridgeAnimationEvent(type, {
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
	} else if (isToggleEventType(type)) {
		event = new VirtualToggleEvent(type, {
			bubbles,
			cancelable,
			composed,
			oldState: typeof ev.oldState === 'string' ? ev.oldState : '',
			newState: typeof ev.newState === 'string' ? ev.newState : '',
		});
	} else if (
		clientX !== undefined ||
		clientY !== undefined ||
		button !== undefined
	) {
		event = new VirtualMouseEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			clientX,
			clientY,
			screenX,
			screenY,
			pageX,
			pageY,
			movementX,
			movementY,
			button,
			buttons,
			ctrlKey,
			shiftKey,
			altKey,
			metaKey,
		});
	} else if (key !== undefined || code !== undefined) {
		event = new VirtualKeyboardEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			key,
			code,
			ctrlKey,
			shiftKey,
			altKey,
			metaKey,
		});
	} else {
		event = new VirtualUIEvent(type, {
			bubbles,
			cancelable,
			composed,
			view,
			detail: typeof ev.detail === 'number' ? ev.detail : 0,
		});
	}

	const eventRec = event as unknown as Record<string, unknown>;
	if (clientX !== undefined && !('clientX' in eventRec)) {
		eventRec.clientX = clientX;
	}
	if (clientY !== undefined && !('clientY' in eventRec)) {
		eventRec.clientY = clientY;
	}
	if (key !== undefined && !('key' in eventRec)) {
		eventRec.key = key;
	}
	if (code !== undefined && !('code' in eventRec)) {
		eventRec.code = code;
	}
	if (button !== undefined && !('button' in eventRec)) {
		eventRec.button = button;
	}

	return markVirtualEventTrusted(event);
}

function hasOwnKey(obj: object): boolean {
	for (const k in obj) {
		if (Object.prototype.hasOwnProperty.call(obj, k)) return true;
	}
	return false;
}

function hasResumableHeapState(heap: unknown): boolean {
	if (!heap || typeof heap !== 'object') return false;
	const rec = heap as Record<string, unknown>;
	if (rec.truncated === true) return false;
	if (rec.resumable === true) return true;
	if (Array.isArray(rec.scopes) && rec.scopes.length > 0) return true;
	if (Array.isArray(rec.closures) && rec.closures.length > 0) return true;
	if (
		rec.fnSources &&
		typeof rec.fnSources === 'object' &&
		hasOwnKey(rec.fnSources)
	) {
		return true;
	}
	return false;
}

function getSkipScriptKeysFromState(
	state: StateHydratePayload | null | undefined,
): string[] {
	if (
		!state ||
		!Array.isArray(state.executedScripts) ||
		state.executedScripts.length === 0
	) {
		return [];
	}
	const heap = state.heap as Record<string, unknown> | undefined;
	if (heap && typeof heap === 'object' && heap.truncated === true) {
		return [];
	}
	if (hasResumableHeapState(heap)) {
		return state.executedScripts;
	}
	if (heap && typeof heap === 'object' && Array.isArray(heap.pureDataScripts)) {
		const rawPure = heap.pureDataScripts;
		if (rawPure.length === 0) return [];
		const hasGlobals = Boolean(state.globals && hasOwnKey(state.globals));
		const allowed = new Set<string>();
		for (let i = 0; i < rawPure.length; i++) {
			const k = rawPure[i];
			if (typeof k === 'string') allowed.add(k);
		}
		if (allowed.size === 0) return [];
		return state.executedScripts.filter(
			(k) => allowed.has(k) && (hasGlobals || !k.startsWith('inline:')),
		);
	}
	return [];
}

export const cssStyleSheetProtoCallbacks = new WeakMap<
	object,
	(sheet: object, batch: boolean) => void
>();

export class VdomWorkerRuntime {
	private readonly wireTarget: WireMessageTarget;
	private readonly useWireProtocol: boolean;
	private readonly fetchResourceCallback?: VdomResourceLoader;
	private readonly fetchBinaryResourceCallback?: VdomBinaryResourceLoader;
	private readonly useWireFetch: boolean;
	private readonly onSyncDialogCallback?: WorkerDialogHandler;
	private readonly evalTimeoutMs?: number;
	private readonly ssrSuspendMode: boolean;
	private ssrDeadlineMs: number;
	private readonly onSsrBudgetExceeded?: () => void;
	private readonly onGuestRaf?: (tabId: string) => void;
	private baselineGlobalKeys = new Set<string>();
	private ssrBudgetExceeded = false;
	private ssrMutationCount = 0;
	private readonly executedScriptKeys = new Set<string>();
	private readonly skipScriptKeys = new Set<string>();
	private pendingSsrState: StateHydratePayload | null = null;
	private lastResumeResult: ResumeHeapResult | null = null;
	private dialogBuffer: SharedArrayBuffer | null = null;
	private syncLayoutBuffer: SharedArrayBuffer | null = null;

	private tabId = '';
	private instanceId = '';
	private url = 'about:blank';
	private origin = 'null';
	private initialCookies = '';
	private suppressLocalStorageSync = false;
	private readonly originLocalStorage = new Map<string, Map<string, string>>();
	private lastEmittedTitle = '';
	private lastEmittedIcon: string | null = null;
	private lastEmittedDescription: string | null = null;
	private lastEmittedThemeColor: string | null = null;
	private lastEmittedPageColorScheme: string | null = null;
	private ssrDomContentLoadedFired = false;
	private ssrLoadFired = false;
	private initialized = false;
	private pendingLoadHtml: VdomWorkerLoadHtmlMessage | null = null;
	private disposed = false;
	private hasOpener = false;
	private hostMeta: {
		userAgent?: string;
		language?: string;
		languages?: readonly string[];
		platform?: string;
		hardwareConcurrency?: number;
		deviceMemory?: number;
		maxTouchPoints?: number;
		devicePixelRatio?: number;
		screen?: HostScreenMetadata;
		hostMseCodecs?: Record<string, boolean>;
	} = {};

	private realm: StompRealm | null = null;
	private lastRealmError: {
		realmId: string;
		message: string;
		stack?: string;
	} | null = null;
	private domBridge: WorkerDomBridgeHandle | null = null;
	private windowObject: unknown = null;
	private windowDispatchEvent: ((event: VirtualEvent) => boolean) | null = null;
	private doc: VirtualDocument | null = null;
	private styleEngine: ScopedStyleEngine | null = null;
	private mutationRing: MutationRing | null = null;
	private geometryCache: LayoutGeometryCache | null = null;
	private pendingMutationCount = 0;
	private deferredMutationCmd: MutationCommand | null = null;
	private flushScheduled = false;
	private flushTimer: ReturnType<typeof setTimeout> | null = null;
	private static readonly MUTATION_FLUSH_COALESCE_MS = 4;
	private readonly pendingAdSlots: Array<{
		nodeId: number;
		selector: string;
		tagName: string;
		id: string;
		className: string;
	}> = [];
	private isParsingHtml = false;
	private readonly removedDuringHtmlParse = new Set<number>();
	private loadGeneration = 0;
	private metaRefreshCount = 0;
	private initialLayoutSynced = false;
	private scriptsRanBeforeInitialLayout = false;
	private readonly currentScriptStack: VirtualElement[] = [];
	private currentScriptExecGen = 0;

	private static readonly MAX_PENDING_IFRAME_POST_MESSAGES = 64;
	private readonly iframeNodes = new Map<number, IframeTrackEntry>();
	private readonly pendingIFramePostMessages = new Map<
		number,
		PendingIFramePostMessage[]
	>();
	private readonly emittedShadowRoots = new Set<number>();
	private isChildFrame = false;
	private parentOrigin = '';
	private childFrameNodeId = 0;
	private frameBridge = '';
	private windowName = '';
	private referrer = '';
	private ancestorOrigins: string[] = [];
	private siblingFrames: Array<{
		nodeId: number;
		name: string;
		origin: string;
	}> = [];
	private childRealmSeq = 0;
	private widgetRelay: WidgetPostMessageRelay | null = null;
	private readonly styleSheetIds = new Map<number, number>();
	private readonly adoptedSheetBindings = new Map<
		object,
		Map<number, { sheetId: number; css: string }>
	>();
	private readonly hostExtendedLayout = new Map<
		number,
		{
			offsetTop?: number;
			offsetLeft?: number;
			offsetParentNodeId?: number | null;
			scrollWidth?: number;
			scrollHeight?: number;
			clientWidth?: number;
			clientHeight?: number;
		}
	>();
	private readonly pendingAdoptedSheetSyncs = new Set<object>();
	private adoptedStyleSheetsDirty = false;
	private readonly loadedLinkUrls = new Map<number, string>();
	private readonly loadedLinkKeys = new Set<string>();
	private executedScripts = new WeakSet<VirtualElement>();
	private dynamicScripts = new WeakSet<VirtualElement>();
	private dynamicLinks = new WeakSet<VirtualElement>();
	private deferredBatchScripts: VirtualElement[] = [];
	private rawInitialHtml = '';
	private offloadedFromRemote = false;
	private offloadedAtMs = 0;
	private lastBrowserRafAt = 0;
	private rafIdleReturnMs = 4000;
	private rafMinHoldMs = 3000;
	private rafIdleTimer: ReturnType<typeof setInterval> | null = null;
	private returnToRemoteEmitted = false;
	private orderedDynamicScripts: Array<{
		generation: number;
		scriptEl: VirtualElement;
		resolvedUrl: string;
		settled: boolean;
		result: PreloadedScriptResult | null;
		run: (res: PreloadedScriptResult) => void;
	}> = [];
	private orderedDynamicScriptsHead = 0;
	private preloadedBlockingScripts = new WeakMap<
		VirtualElement,
		PreloadedBlockingScript
	>();
	private readonly pendingAsyncScriptLaunchers = new Map<
		VirtualElement,
		() => void
	>();
	private readonly preloadedResources = new Map<
		string,
		{
			promise: Promise<PreloadedScriptResult>;
			bytes: number;
			settled: boolean;
			pinned: boolean;
		}
	>();
	private preloadedResourceBytes = 0;
	private activePreloadCount = 0;
	private readonly highPriorityPreloadQueue: Array<() => void> = [];
	private highPriorityPreloadHead = 0;
	private readonly normalPriorityPreloadQueue: Array<() => void> = [];
	private normalPriorityPreloadHead = 0;
	private readonly preloadQueue: Array<() => void> = [];
	private preloadQueueHead = 0;
	private nextShadowSheetId = 0x40000000;
	private activeRenderGateTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingBlockingSheetsPromise: Promise<void> | null = null;
	private lastViewportWidth = 0;
	private lastViewportHeight = 0;
	private hasAuthoritativeViewport = false;
	private lastViewportDpr = 1;
	private hostColorScheme: 'light' | 'dark' = 'light';
	private hostReducedMotion: 'no-preference' | 'reduce' = 'no-preference';
	private hostForcedColors: 'none' | 'active' = 'none';
	private hostPrefersContrast: 'no-preference' | 'more' | 'less' | 'custom' =
		'no-preference';
	private hostPrefersReducedTransparency: 'no-preference' | 'reduce' =
		'no-preference';
	private hostInvertedColors: 'none' | 'inverted' = 'none';
	private hostColorGamut: 'srgb' | 'p3' | 'rec2020' = 'srgb';
	private hostHover: 'hover' | 'none' = 'hover';
	private hostAnyHover: 'hover' | 'none' = 'hover';
	private hostPointer: 'fine' | 'coarse' | 'none' = 'fine';
	private hostAnyPointer: 'fine' | 'coarse' | 'none' = 'fine';
	private installedMatchMediaFn: ((query: string) => unknown) | null = null;
	private readonly activeMediaQueryLists = new Set<{
		media: string;
		lastMatches: boolean;
		mqlRef: WeakRef<VirtualMediaQueryList>;
	}>();
	private resizeDispatchScheduled = false;
	private pendingResizeRafId: ReturnType<typeof setTimeout> | number | null =
		null;
	private pendingResizeUsesRaf = false;
	private readonly pendingWebStoreCalls = new Map<
		number,
		{
			resolve: (res: {
				value?: unknown;
				error?: string;
				result?: unknown;
			}) => void;
			reject: (err: Error) => void;
		}
	>();
	private readonly webStoreEventListeners = new Map<
		string,
		Set<(arg: unknown) => void>
	>();
	private importMap: ImportMapData = { imports: {}, scopes: {} };
	private readonly moduleCache = new Map<string, Record<string, unknown>>();
	private readonly modulePending = new Map<
		string,
		Promise<Record<string, unknown>>
	>();
	private nextInlineModuleId = 1;
	private readonly pendingResourceFetches = new Map<
		number,
		PendingResourceFetch
	>();
	private readonly pendingBinaryResourceFetches = new Map<
		number,
		PendingBinaryResourceFetch
	>();
	private readonly pendingStreamFetches = new Map<
		number,
		{
			controller: ReadableStreamDefaultController<Uint8Array> | null;
			closed: boolean;
			cleanupSignal?: () => void;
		}
	>();
	private nextResourceReqId = 1;
	private readonly peerPorts = new Map<string, PeerPortEntry>();
	private nextPeerId = 1;
	private readonly mediaEventListeners = new Set<
		(ev: Record<string, unknown>) => void
	>();
	private readonly transferredCanvases = new Map<number, OffscreenCanvas>();
	private readonly canvasTransferListeners = new Set<
		(nodeId: number, offscreen: OffscreenCanvas) => void
	>();
	private readonly wsEventListeners = new Set<
		(ev: Record<string, unknown>) => void
	>();

	constructor(
		target: WireMessageTarget | VdomWorkerPostFn,
		options: VdomWorkerRuntimeOptions = {},
	) {
		this.wireTarget = toWireTarget(target);
		this.useWireProtocol = options.useWireProtocol !== false;
		this.fetchResourceCallback = options.fetchResource;
		this.fetchBinaryResourceCallback = options.fetchBinaryResource;
		this.useWireFetch = options.useWireFetch === true;
		this.onSyncDialogCallback = options.onSyncDialog;
		this.evalTimeoutMs = options.evalTimeoutMs;
		this.ssrSuspendMode = options.ssrSuspendMode === true;
		this.ssrDeadlineMs = options.ssrDeadlineMs ?? 0;
		this.onSsrBudgetExceeded = options.onSsrBudgetExceeded;
		this.onGuestRaf = options.onGuestRaf;
	}

	get realmInstance(): StompRealm | null {
		return this.realm;
	}

	getExecutedScriptKeys(): string[] {
		return Array.from(this.executedScriptKeys);
	}

	getDomMutationCount(): number {
		return this.ssrMutationCount;
	}

	getSsrBudgetExceeded(): boolean {
		return this.ssrBudgetExceeded;
	}

	getLastResumeResult(): ResumeHeapResult | null {
		return this.lastResumeResult;
	}

	setSsrDeadline(deadlineMs: number): void {
		this.ssrDeadlineMs = deadlineMs;
	}

	/**
	 * Capture the current DOM HTML and resumable state payload so execution can
	 * migrate from the server runtime into the browser runtime.
	 */
	exportMigrationSnapshot(): {
		html: string;
		state: StateHydratePayload;
	} | null {
		if (!this.doc || !this.realm) return null;
		const globalObj = this.realm.globalThis as Record<string, unknown>;
		const readStorage = (
			name: 'localStorage' | 'sessionStorage',
		): Record<string, string> => {
			const out: Record<string, string> = Object.create(null);
			const storage = globalObj[name] as
				| {
						length?: number;
						key?: (index: number) => string | null;
						getItem?: (k: string) => string | null;
				  }
				| undefined;
			if (
				!storage ||
				typeof storage.key !== 'function' ||
				typeof storage.getItem !== 'function'
			) {
				return out;
			}
			const len = typeof storage.length === 'number' ? storage.length : 0;
			for (let i = 0; i < len; i++) {
				const k = storage.key(i);
				if (k === null) continue;
				const v = storage.getItem(k);
				if (v !== null) out[k] = String(v);
			}
			return out;
		};
		const readCookies = (): string[] => {
			const cookies: string[] = [];
			const docObj = globalObj.document as { cookie?: string } | undefined;
			const cookieStr =
				typeof docObj?.cookie === 'string' && docObj.cookie
					? docObj.cookie
					: this.initialCookies;
			if (cookieStr) {
				const len = cookieStr.length;
				let start = 0;
				while (start < len) {
					const semi = cookieStr.indexOf(';', start);
					let s = start;
					let e = semi === -1 ? len : semi;
					while (s < e) {
						const c = cookieStr.charCodeAt(s);
						if (c !== 32 && (c < 9 || c > 13)) break;
						s++;
					}
					while (e > s) {
						const c = cookieStr.charCodeAt(e - 1);
						if (c !== 32 && (c < 9 || c > 13)) break;
						e--;
					}
					if (e > s) cookies.push(cookieStr.slice(s, e));
					if (semi === -1) break;
					start = semi + 1;
				}
			}
			return cookies;
		};

		// When AST closure lifting is disabled (ssrSuspendMode === false), the
		// server heap cannot be resumed. Export the clean initial HTML plus
		// cookies/storage and a truncated heap marker so the browser worker
		// cleanly re-executes scripts without stale DOM/chunk nodes.
		if (!this.ssrSuspendMode) {
			const cleanHtml =
				this.rawInitialHtml ||
				(this.doc.documentElement
					? `<!doctype html>${serializeNode(this.doc.documentElement)}`
					: serializeChildren(this.doc));
			return {
				html: cleanHtml,
				state: {
					version: 1,
					executedScripts: [],
					globals: {},
					storage: {
						localStorage: readStorage('localStorage'),
						sessionStorage: readStorage('sessionStorage'),
					},
					cookies: readCookies(),
					pendingTimers: [],
					heap: {
						version: 1,
						truncated: true,
					} as unknown as SerializedHeapSnapshot,
					stats: {
						ssrMs: 0,
						scriptsExecuted: 0,
						domMutations: this.ssrMutationCount,
					},
				},
			};
		}

		const stampedDynamicScripts: VirtualElement[] = [];
		const stampedDynamicLinks: VirtualElement[] = [];
		try {
			stampSsrNodeIds(this.doc);
			const scriptNodes = this.doc.getElementsByTagName('script');
			for (let i = 0; i < scriptNodes.length; i++) {
				const el = scriptNodes[i];
				if (
					this.dynamicScripts.has(el) &&
					!el.hasAttribute('data-vdom-dyn-script')
				) {
					el.setAttribute('data-vdom-dyn-script', '1');
					stampedDynamicScripts.push(el);
				}
			}
			const linkNodes = this.doc.getElementsByTagName('link');
			for (let i = 0; i < linkNodes.length; i++) {
				const el = linkNodes[i];
				if (
					this.dynamicLinks.has(el) &&
					!el.hasAttribute('data-vdom-dyn-link')
				) {
					el.setAttribute('data-vdom-dyn-link', '1');
					stampedDynamicLinks.push(el);
				}
			}
		} catch {
			// Continue with best-effort HTML/state export if stamping fails.
		}
		let html: string;
		try {
			html = this.doc.documentElement
				? `<!doctype html>${serializeNode(this.doc.documentElement)}`
				: serializeChildren(this.doc);
		} finally {
			for (const el of stampedDynamicScripts) {
				el.removeAttribute('data-vdom-dyn-script');
			}
			for (const el of stampedDynamicLinks) {
				el.removeAttribute('data-vdom-dyn-link');
			}
		}
		const executedScripts = this.getExecutedScriptKeys();
		const baseline = this.baselineGlobalKeys;

		const isPureJsonData = (val: unknown, seen?: Set<object>): boolean => {
			if (
				val === null ||
				val === undefined ||
				typeof val === 'string' ||
				typeof val === 'boolean'
			) {
				return true;
			}
			if (typeof val === 'number') {
				return Number.isFinite(val);
			}
			if (typeof val !== 'object') {
				return false;
			}
			if (seen?.has(val)) return false;
			if (!seen) seen = new Set<object>();
			seen.add(val);
			if (Array.isArray(val)) {
				for (let i = 0; i < val.length; i++) {
					if (!isPureJsonData(val[i], seen)) return false;
				}
				return true;
			}
			const proto = Object.getPrototypeOf(val);
			if (proto !== Object.prototype && proto !== null) {
				return false;
			}
			const maybeThenable = val as { then?: unknown };
			if (typeof maybeThenable.then === 'function') {
				return false;
			}
			const hasOwn = Object.prototype.hasOwnProperty;
			for (const key in val) {
				if (!hasOwn.call(val, key)) continue;
				let propVal: unknown;
				try {
					propVal = (val as Record<string, unknown>)[key];
				} catch {
					return false;
				}
				if (!isPureJsonData(propVal, seen)) return false;
			}
			return true;
		};
		const globals: Record<string, unknown> = {};
		const hasOwn = Object.prototype.hasOwnProperty;
		for (const key in globalObj) {
			if (!hasOwn.call(globalObj, key)) continue;
			if (baseline.has(key)) continue;
			let val: unknown;
			try {
				val = globalObj[key];
			} catch {
				continue;
			}
			if (val === undefined || typeof val === 'function') continue;
			if (!isPureJsonData(val)) continue;
			try {
				globals[key] =
					val === null || typeof val !== 'object' ? val : clonePureJson(val);
			} catch {
				// Skip non-JSON-serializable globals in the plain fallback map.
			}
		}

		let heapSnapshot: SerializedHeapSnapshot | undefined;
		try {
			heapSnapshot = suspendHeap({
				globalObject: globalObj,
				document: this.doc,
				baselineGlobalKeys: baseline,
				now: Date.now(),
			});
		} catch {
			heapSnapshot = undefined;
		}

		const cookies = readCookies();

		const state: StateHydratePayload = {
			version: 1,
			executedScripts,
			globals,
			storage: {
				localStorage: readStorage('localStorage'),
				sessionStorage: readStorage('sessionStorage'),
			},
			cookies,
			pendingTimers: [],
			stats: {
				ssrMs: 0,
				scriptsExecuted: executedScripts.length,
				domMutations: this.ssrMutationCount,
			},
		};
		if (heapSnapshot) state.heap = heapSnapshot;
		return { html, state };
	}

	/**
	 * Hydrate resumable SSR state (localStorage, sessionStorage, cookies,
	 * window globals, skipped boot script keys, and 2-pass cyclic heap /
	 * closures / DOM event listeners / pending timers) into this runtime.
	 */
	applyHydrationState(state: StateHydratePayload): ResumeHeapResult | null {
		if (!this.realm || !this.doc) return null;
		const globalObj = this.realm.globalThis as Record<string, unknown>;
		const rawHeap = state.heap as SerializedHeapSnapshot | undefined;
		const heapTruncated = Boolean(
			rawHeap && typeof rawHeap === 'object' && rawHeap.truncated === true,
		);
		// Hydrate storage and cookies even when the heap snapshot is truncated
		// so non-resumable offloads preserve server cookies/storage while cleanly
		// re-executing page scripts from scratch.
		const hydrateStorage = (
			name: 'localStorage' | 'sessionStorage',
			entries: Record<string, string>,
		): void => {
			const storage = globalObj[name] as
				{ setItem?: (k: string, v: string) => void } | undefined;
			if (!storage || typeof storage.setItem !== 'function') return;
			for (const k in entries) {
				if (!Object.prototype.hasOwnProperty.call(entries, k)) continue;
				const v = entries[k];
				try {
					storage.setItem(k, typeof v === 'string' ? v : String(v));
				} catch {
					// Ignore quota/security errors.
				}
			}
		};
		if (state.storage?.localStorage) {
			hydrateStorage('localStorage', state.storage.localStorage);
		}
		if (state.storage?.sessionStorage) {
			hydrateStorage('sessionStorage', state.storage.sessionStorage);
		}
		if (Array.isArray(state.cookies) && state.cookies.length > 0) {
			const docObj = globalObj.document as { cookie?: string } | undefined;
			if (docObj) {
				for (const rawCookie of state.cookies) {
					try {
						docObj.cookie = rawCookie;
					} catch {
						// Ignore invalid cookie strings.
					}
				}
			}
		}

		if (heapTruncated) {
			buildSsrNodeMap(this.doc);
			return null;
		}
		const heapResumable = hasResumableHeapState(rawHeap);
		if (heapResumable && rawHeap?.readyEventsFired?.domContentLoaded) {
			this.ssrDomContentLoadedFired = true;
		}
		if (heapResumable && rawHeap?.readyEventsFired?.load) {
			this.ssrLoadFired = true;
		}

		// 1. Mark only resumable-heap or explicitly verified pure-data scripts as skipped.
		for (const key of getSkipScriptKeysFromState(state)) {
			this.skipScriptKeys.add(key);
		}

		// 4. Hydrate plain JSON globals only when scripts are skipped or heap is resumable.
		// Non-resumable full re-execution must start with a clean window so class instances
		// (e.g. YouTube ytPubsub2Pubsub2Instance) and Promises/webpack chunks are not clobbered.
		if (
			(heapResumable || this.skipScriptKeys.size > 0) &&
			state.globals &&
			typeof state.globals === 'object'
		) {
			const g = state.globals;
			for (const k in g) {
				if (!Object.prototype.hasOwnProperty.call(g, k)) continue;
				try {
					globalObj[k] = g[k];
				} catch {
					// Ignore non-writable globals.
				}
			}
		}

		// 5. Perform 2-pass cyclic heap + AST-lifted closure + DOM listener + timer resurrection.
		const hasPureDataHeap =
			this.skipScriptKeys.size > 0 &&
			Boolean(
				rawHeap &&
				typeof rawHeap === 'object' &&
				rawHeap.version === 1 &&
				Array.isArray(rawHeap.objects) &&
				rawHeap.globals &&
				typeof rawHeap.globals === 'object' &&
				hasOwnKey(rawHeap.globals),
			);
		let resumeResult: ResumeHeapResult | null = null;
		if (
			(heapResumable || hasPureDataHeap) &&
			state.heap &&
			typeof state.heap === 'object' &&
			(state.heap as SerializedHeapSnapshot).version === 1
		) {
			resumeResult = resumeHeap({
				globalObject: globalObj,
				document: this.doc,
				evalInRealm: (code, _filename) => {
					return this.realm?.evaluate(`${code}\n;undefined;`);
				},
				heap: state.heap as SerializedHeapSnapshot,
			});
			this.lastResumeResult = resumeResult;
		} else if (state.heap && typeof state.heap === 'object') {
			buildSsrNodeMap(this.doc);
		}
		if (
			!heapResumable &&
			Array.isArray(state.pendingTimers) &&
			state.pendingTimers.length > 0
		) {
			// Non-heap fallback: resume any string-source pending timers.
			for (const t of state.pendingTimers) {
				if (!t.callbackSource) continue;
				const fnName = t.kind === 'interval' ? 'setInterval' : 'setTimeout';
				const rawDelay = Number(t.remainingMs);
				const delay = Number.isFinite(rawDelay) ? Math.max(0, rawDelay) : 0;
				try {
					this.realm.evaluate(
						`${fnName}(${t.callbackSource}, ${delay});\nundefined;`,
					);
				} catch {
					// Ignore non-resumable timer callback source.
				}
			}
		}

		return resumeResult;
	}

	get isInitialized(): boolean {
		return this.initialized;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	get currentTabId(): string {
		return this.tabId;
	}

	get currentOrigin(): string {
		return this.origin;
	}

	get currentUrl(): string {
		return this.url;
	}

	get document(): VirtualDocument | null {
		return this.doc;
	}

	get styles(): ScopedStyleEngine | null {
		return this.styleEngine;
	}

	get ring(): MutationRing | null {
		return this.mutationRing;
	}

	private send(
		opcode: WireOpcode,
		payload: unknown,
		plainType: string,
		opts?: WireEncodeOptions,
	): void {
		try {
			if (this.useWireProtocol) {
				sendWireFrame(this.wireTarget, opcode, payload, undefined, opts);
				return;
			}
			if (payload instanceof Uint8Array) {
				const buf =
					payload.byteOffset === 0 &&
					payload.byteLength === payload.buffer.byteLength
						? (payload.buffer as ArrayBuffer)
						: payload.slice().buffer;
				this.wireTarget.postMessage(
					{
						type: plainType,
						tabId: this.tabId,
						mode: this.mutationRing?.mode ?? 'transfer',
						buffer: buf,
					},
					[buf],
				);
				return;
			}
			this.wireTarget.postMessage(
				typeof payload === 'object' && payload !== null
					? Object.assign(
							{ type: plainType },
							payload as Record<string, unknown>,
						)
					: { type: plainType, payload },
			);
		} catch {
			// Guard against DataCloneError or detached buffers crashing the worker.
		}
	}

	handleMessage(raw: unknown, ports?: readonly MessagePortLike[]): void {
		if (isWireFrame(raw)) {
			try {
				const frame = decodeWireFrame<Record<string, unknown>>(raw);
				if (this.disposed && frame.opcode !== WIRE_OP.DISPOSE) {
					return;
				}
				this.dispatchWireOpcode(frame.opcode, frame.payload, frame.seq, ports);
			} catch (err) {
				const message =
					err instanceof Error ? err.message : String(err ?? 'Wire error');
				this.send(WIRE_OP.ERROR, { tabId: this.tabId, message }, 'STOMP_ERROR');
			}
			return;
		}

		// Plain-object fallback for direct unit-test injection and Transferable payloads.
		if (!raw || typeof raw !== 'object') {
			return;
		}
		const rawObj = raw as Record<string, unknown>;
		if (
			rawObj.opcode === WIRE_OP.CANVAS_TRANSFER ||
			rawObj.type === 'CANVAS_TRANSFER'
		) {
			if (!this.disposed) {
				this.handleCanvasTransfer(rawObj);
			}
			return;
		}
		if (rawObj.opcode === WIRE_OP.WS_EVENT || rawObj.type === 'WS_EVENT') {
			if (!this.disposed) {
				const ev =
					rawObj.event && typeof rawObj.event === 'object'
						? (rawObj.event as Record<string, unknown>)
						: rawObj;
				this.dispatchWsEvent(ev);
			}
			return;
		}
		if (
			rawObj.type === 'FETCH_RESOURCE_RESULT' ||
			rawObj.type === 'FETCH_BINARY_RESOURCE_RESULT' ||
			rawObj.type === 'FETCH_STREAM_START' ||
			rawObj.type === 'FETCH_STREAM_CHUNK' ||
			rawObj.type === 'FETCH_STREAM_END' ||
			rawObj.type === 'FETCH_STREAM_ERROR'
		) {
			if (!this.disposed) {
				this.handleCustomWireMessage(rawObj);
			}
			return;
		}
		const msg = raw as VdomWorkerInboundMessage;
		if (typeof msg.type !== 'string') {
			return;
		}
		if (this.disposed && msg.type !== 'DISPOSE') {
			return;
		}

		switch (msg.type) {
			case 'INIT':
				this.handleInit(msg);
				break;
			case 'SYNC_DIALOG_INIT':
				if (isSharedArrayBuffer(msg.dialogBuffer)) {
					this.dialogBuffer = msg.dialogBuffer;
				}
				if (isSharedArrayBuffer(msg.syncLayoutBuffer)) {
					this.syncLayoutBuffer = msg.syncLayoutBuffer;
				}
				break;
			case 'SYNC_LAYOUT_INIT':
				if (isSharedArrayBuffer(msg.syncLayoutBuffer)) {
					this.syncLayoutBuffer = msg.syncLayoutBuffer;
				}
				break;
			case 'STOMP_WASM_MODULES':
				applyPrecompiledWasmModules(msg);
				break;
			case 'LOAD_HTML':
				this.handleLoadHtml(msg);
				break;
			case 'EVAL':
				this.handleEval(msg, 0);
				break;
			case 'EVENT':
				this.handleEvent(msg);
				break;
			case 'LAYOUT_SYNC':
				this.handleLayoutSync(msg as unknown as Record<string, unknown>);
				break;
			case 'PORT_CONNECT':
				this.handlePortConnect(msg, ports);
				break;
			case 'MEDIA_ENV_UPDATE':
				this.handleCustomWireMessage(msg as unknown as Record<string, unknown>);
				break;
			case 'DISPOSE':
				this.dispose();
				break;
		}
	}

	private dispatchWireOpcode(
		opcode: WireOpcode,
		payload: unknown,
		seq: number,
		ports?: readonly MessagePortLike[],
	): void {
		const data = (payload ?? {}) as Record<string, unknown>;
		switch (opcode) {
			case WIRE_OP.INIT:
				this.handleInit({
					type: 'INIT',
					tabId: String(data.tabId ?? ''),
					url: typeof data.url === 'string' ? data.url : undefined,
					instanceId:
						typeof data.instanceId === 'string' ? data.instanceId : undefined,
					syncLayoutBuffer: isSharedArrayBuffer(data.syncLayoutBuffer)
						? data.syncLayoutBuffer
						: undefined,
					html: typeof data.html === 'string' ? data.html : undefined,
					origin: typeof data.origin === 'string' ? data.origin : undefined,
					initialCookies:
						typeof data.initialCookies === 'string'
							? data.initialCookies
							: undefined,
					initialLocalStorage:
						data.initialLocalStorage &&
						typeof data.initialLocalStorage === 'object'
							? (data.initialLocalStorage as Record<string, string>)
							: undefined,
					hasOpener:
						typeof data.hasOpener === 'boolean' ? data.hasOpener : undefined,
					isChildFrame:
						typeof data.isChildFrame === 'boolean'
							? data.isChildFrame
							: undefined,
					parentOrigin:
						typeof data.parentOrigin === 'string'
							? data.parentOrigin
							: undefined,
					childFrameNodeId:
						typeof data.childFrameNodeId === 'number'
							? data.childFrameNodeId
							: undefined,
					frameBridge:
						typeof data.frameBridge === 'string' ? data.frameBridge : undefined,
					windowName:
						typeof data.windowName === 'string' ? data.windowName : undefined,
					referrer:
						typeof data.referrer === 'string' ? data.referrer : undefined,
					ancestorOrigins: Array.isArray(data.ancestorOrigins)
						? toStringArray(data.ancestorOrigins)
						: undefined,
					siblingFrames: Array.isArray(data.siblingFrames)
						? normalizeSiblingFrames(data.siblingFrames)
						: undefined,
					userAgent:
						typeof data.userAgent === 'string' ? data.userAgent : undefined,
					language:
						typeof data.language === 'string' ? data.language : undefined,
					languages: Array.isArray(data.languages)
						? toStringArray(data.languages)
						: undefined,
					platform:
						typeof data.platform === 'string' ? data.platform : undefined,
					hardwareConcurrency:
						typeof data.hardwareConcurrency === 'number'
							? data.hardwareConcurrency
							: undefined,
					deviceMemory:
						typeof data.deviceMemory === 'number'
							? data.deviceMemory
							: undefined,
					maxTouchPoints:
						typeof data.maxTouchPoints === 'number'
							? data.maxTouchPoints
							: undefined,
					devicePixelRatio:
						typeof data.devicePixelRatio === 'number'
							? data.devicePixelRatio
							: undefined,
					screen:
						data.screen && typeof data.screen === 'object'
							? (data.screen as HostScreenMetadata)
							: undefined,
					hostMseCodecs:
						data.hostMseCodecs && typeof data.hostMseCodecs === 'object'
							? (data.hostMseCodecs as Record<string, boolean>)
							: undefined,
					colorScheme:
						data.colorScheme === 'dark' || data.colorScheme === 'light'
							? data.colorScheme
							: undefined,
					reducedMotion:
						data.reducedMotion === 'reduce' ||
						data.reducedMotion === 'no-preference'
							? data.reducedMotion
							: undefined,
					forcedColors:
						data.forcedColors === 'active' || data.forcedColors === 'none'
							? data.forcedColors
							: undefined,
					prefersContrast:
						data.prefersContrast === 'no-preference' ||
						data.prefersContrast === 'more' ||
						data.prefersContrast === 'less' ||
						data.prefersContrast === 'custom'
							? data.prefersContrast
							: undefined,
					prefersReducedTransparency:
						data.prefersReducedTransparency === 'reduce' ||
						data.prefersReducedTransparency === 'no-preference'
							? data.prefersReducedTransparency
							: undefined,
					invertedColors:
						data.invertedColors === 'inverted' || data.invertedColors === 'none'
							? data.invertedColors
							: undefined,
					colorGamut:
						data.colorGamut === 'srgb' ||
						data.colorGamut === 'p3' ||
						data.colorGamut === 'rec2020'
							? data.colorGamut
							: undefined,
					hover:
						data.hover === 'hover' || data.hover === 'none'
							? data.hover
							: undefined,
					anyHover:
						data.anyHover === 'hover' || data.anyHover === 'none'
							? data.anyHover
							: undefined,
					pointer:
						data.pointer === 'fine' ||
						data.pointer === 'coarse' ||
						data.pointer === 'none'
							? data.pointer
							: undefined,
					anyPointer:
						data.anyPointer === 'fine' ||
						data.anyPointer === 'coarse' ||
						data.anyPointer === 'none'
							? data.anyPointer
							: undefined,
				});
				break;
			case WIRE_OP.LOAD_HTML:
				this.handleLoadHtml({
					type: 'LOAD_HTML',
					url: typeof data.url === 'string' ? data.url : undefined,
					html: String(data.html ?? ''),
					initialCookies:
						typeof data.initialCookies === 'string'
							? data.initialCookies
							: undefined,
					initialLocalStorage:
						data.initialLocalStorage &&
						typeof data.initialLocalStorage === 'object'
							? (data.initialLocalStorage as Record<string, string>)
							: undefined,
					ssrState:
						data.ssrState && typeof data.ssrState === 'object'
							? (data.ssrState as StateHydratePayload)
							: undefined,
					offloadedFromRemote: Boolean(data.offloadedFromRemote),
					rafIdleReturnMs:
						typeof data.rafIdleReturnMs === 'number'
							? data.rafIdleReturnMs
							: undefined,
					rafMinHoldMs:
						typeof data.rafMinHoldMs === 'number'
							? data.rafMinHoldMs
							: undefined,
				});
				break;
			case WIRE_OP.EVAL:
				this.handleEval(
					{
						type: 'EVAL',
						code: String(data.code ?? ''),
						requestId:
							typeof data.requestId === 'string' ||
							typeof data.requestId === 'number'
								? data.requestId
								: seq,
					},
					seq,
				);
				break;
			case WIRE_OP.EVENT: {
				const rawEvent =
					data.event && typeof data.event === 'object'
						? (data.event as ForwardedViewportEvent & Record<string, unknown>)
						: undefined;
				const merged = rawEvent
					? rawEvent
					: ({
							type:
								typeof data.eventType === 'string'
									? data.eventType
									: typeof data.type === 'string'
										? data.type
										: '',
							nodeId: typeof data.nodeId === 'number' ? data.nodeId : -1,
							relatedTargetNodeId:
								typeof data.relatedTargetNodeId === 'number' ||
								data.relatedTargetNodeId === null
									? data.relatedTargetNodeId
									: undefined,
							bubbles: typeof data.bubbles === 'boolean' ? data.bubbles : true,
							cancelable:
								typeof data.cancelable === 'boolean' ? data.cancelable : true,
							composed:
								typeof data.composed === 'boolean' ? data.composed : undefined,
							value: typeof data.value === 'string' ? data.value : undefined,
							checked:
								typeof data.checked === 'boolean' ? data.checked : undefined,
							key: typeof data.key === 'string' ? data.key : undefined,
							code: typeof data.code === 'string' ? data.code : undefined,
							keyCode:
								typeof data.keyCode === 'number' ? data.keyCode : undefined,
							charCode:
								typeof data.charCode === 'number' ? data.charCode : undefined,
							button: typeof data.button === 'number' ? data.button : undefined,
							buttons:
								typeof data.buttons === 'number' ? data.buttons : undefined,
							clientX:
								typeof data.clientX === 'number' ? data.clientX : undefined,
							clientY:
								typeof data.clientY === 'number' ? data.clientY : undefined,
							screenX:
								typeof data.screenX === 'number' ? data.screenX : undefined,
							screenY:
								typeof data.screenY === 'number' ? data.screenY : undefined,
							pageX: typeof data.pageX === 'number' ? data.pageX : undefined,
							pageY: typeof data.pageY === 'number' ? data.pageY : undefined,
							offsetX:
								typeof data.offsetX === 'number' ? data.offsetX : undefined,
							offsetY:
								typeof data.offsetY === 'number' ? data.offsetY : undefined,
							ctrlKey:
								typeof data.ctrlKey === 'boolean' ? data.ctrlKey : undefined,
							shiftKey:
								typeof data.shiftKey === 'boolean' ? data.shiftKey : undefined,
							altKey:
								typeof data.altKey === 'boolean' ? data.altKey : undefined,
							metaKey:
								typeof data.metaKey === 'boolean' ? data.metaKey : undefined,
							repeat:
								typeof data.repeat === 'boolean' ? data.repeat : undefined,
							isComposing:
								typeof data.isComposing === 'boolean'
									? data.isComposing
									: undefined,
							location:
								typeof data.location === 'number' ? data.location : undefined,
							data:
								typeof data.data === 'string' || data.data === null
									? data.data
									: undefined,
							inputType:
								typeof data.inputType === 'string' ? data.inputType : undefined,
							deltaX: typeof data.deltaX === 'number' ? data.deltaX : undefined,
							deltaY: typeof data.deltaY === 'number' ? data.deltaY : undefined,
							deltaZ: typeof data.deltaZ === 'number' ? data.deltaZ : undefined,
							pointerId:
								typeof data.pointerId === 'number' ? data.pointerId : undefined,
							pointerType:
								typeof data.pointerType === 'string'
									? data.pointerType
									: undefined,
							pressure:
								typeof data.pressure === 'number' ? data.pressure : undefined,
							width: typeof data.width === 'number' ? data.width : undefined,
							height: typeof data.height === 'number' ? data.height : undefined,
							isPrimary:
								typeof data.isPrimary === 'boolean'
									? data.isPrimary
									: undefined,
							tiltX: typeof data.tiltX === 'number' ? data.tiltX : undefined,
							tiltY: typeof data.tiltY === 'number' ? data.tiltY : undefined,
							twist: typeof data.twist === 'number' ? data.twist : undefined,
							deltaMode:
								typeof data.deltaMode === 'number' ? data.deltaMode : undefined,
							which: typeof data.which === 'number' ? data.which : undefined,
							detail: typeof data.detail === 'number' ? data.detail : undefined,
							movementX:
								typeof data.movementX === 'number' ? data.movementX : undefined,
							movementY:
								typeof data.movementY === 'number' ? data.movementY : undefined,
							pointerLockNodeId:
								typeof data.pointerLockNodeId === 'number' ||
								data.pointerLockNodeId === null
									? data.pointerLockNodeId
									: undefined,
							fullscreenNodeId:
								typeof data.fullscreenNodeId === 'number' ||
								data.fullscreenNodeId === null
									? data.fullscreenNodeId
									: undefined,
							selectionStart:
								typeof data.selectionStart === 'number'
									? data.selectionStart
									: undefined,
							selectionEnd:
								typeof data.selectionEnd === 'number'
									? data.selectionEnd
									: undefined,
							scrollTop:
								typeof data.scrollTop === 'number' ? data.scrollTop : undefined,
							scrollLeft:
								typeof data.scrollLeft === 'number'
									? data.scrollLeft
									: undefined,
						} as ForwardedViewportEvent & Record<string, unknown>);
				this.handleEvent({
					type: 'EVENT',
					event: merged,
				});
				break;
			}
			case WIRE_OP.LAYOUT_SYNC:
				this.handleLayoutSync(data);
				break;
			case WIRE_OP.PORT_CONNECT:
				this.handlePortConnect(
					{
						type: 'PORT_CONNECT',
						peerId: typeof data.peerId === 'string' ? data.peerId : undefined,
						peerOrigin:
							typeof data.peerOrigin === 'string' ? data.peerOrigin : undefined,
						targetOrigin:
							typeof data.targetOrigin === 'string'
								? data.targetOrigin
								: undefined,
					},
					ports,
				);
				break;
			case WIRE_OP.POST_MESSAGE:
				this.deliverPeerPayload(
					data as unknown as Partial<VdomPeerPayload>,
					typeof data.peerId === 'string' ? data.peerId : 'host',
				);
				break;
			case WIRE_OP.PING:
				this.send(WIRE_OP.PONG, { tabId: this.tabId }, 'STOMP_PONG', { seq });
				break;
			case WIRE_OP.MEDIA_EVENT: {
				const ev =
					data && typeof data === 'object'
						? data
						: ({} as Record<string, unknown>);
				for (const cb of this.mediaEventListeners) {
					try {
						cb(ev);
					} catch {
						// Ignore listener errors.
					}
				}
				break;
			}
			case WIRE_OP.CANVAS_TRANSFER:
				this.handleCanvasTransfer(data);
				break;
			case WIRE_OP.WS_EVENT: {
				const ev =
					data && typeof data === 'object'
						? data
						: ({} as Record<string, unknown>);
				this.dispatchWsEvent(ev);
				break;
			}
			case WIRE_OP.CUSTOM:
				this.handleCustomWireMessage(data);
				break;
			case WIRE_OP.DISPOSE:
				this.dispose();
				break;
			default:
				break;
		}
	}

	private handleCanvasTransfer(data: Record<string, unknown>): void {
		if (this.disposed) return;
		const nodeId = Number(data.nodeId);
		const offscreen = (data.offscreen ?? data.canvas) as
			OffscreenCanvas | undefined;
		if (!Number.isFinite(nodeId) || nodeId <= 0 || !offscreen) return;
		this.transferredCanvases.set(nodeId, offscreen);
		for (const cb of this.canvasTransferListeners) {
			try {
				cb(nodeId, offscreen);
			} catch {
				// Ignore listener errors.
			}
		}
	}

	private dispatchWsEvent(ev: Record<string, unknown>): void {
		for (const cb of this.wsEventListeners) {
			try {
				cb(ev);
			} catch {
				// Ignore listener errors.
			}
		}
	}

	private handleCustomWireMessage(data: Record<string, unknown>): void {
		const customKind =
			typeof data.type === 'string'
				? data.type
				: typeof data.kind === 'string'
					? data.kind
					: '';
		if (customKind === 'VIEWPORT_RESIZE') {
			const rawWidth = Number(data.width);
			const rawHeight = Number(data.height);
			const width = Number.isFinite(rawWidth) ? Math.round(rawWidth) : 0;
			const height = Number.isFinite(rawHeight) ? Math.round(rawHeight) : 0;
			const dpr = Number(data.dpr);
			if (width > 0 && height > 0) {
				const validDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : undefined;
				const changed =
					width !== this.lastViewportWidth ||
					height !== this.lastViewportHeight ||
					(validDpr !== undefined && validDpr !== this.lastViewportDpr);
				this.lastViewportWidth = width;
				this.lastViewportHeight = height;
				this.hasAuthoritativeViewport = true;
				if (validDpr !== undefined) {
					this.lastViewportDpr = validDpr;
				}
				this.domBridge?.setViewport(width, height, validDpr);
				this.styleEngine?.setMediaEnv({
					width,
					height,
					dpr: this.lastViewportDpr,
				});
				if (this.geometryCache && this.doc?.documentElement) {
					const docElId = this.doc.documentElement.nodeId;
					const prevGeom = this.geometryCache.readGeometry(docElId);
					if (prevGeom) {
						this.geometryCache.writeGeometry(docElId, {
							...prevGeom,
							width,
							height,
						});
					}
				}
				if (
					changed &&
					this.initialized &&
					this.doc &&
					!this.doc.isDisposed &&
					!this.disposed
				) {
					this.emitPageMeta();
					if (data.initial !== true) {
						this.scheduleResizeDispatch();
					}
				}
			}
			return;
		}
		if (customKind === 'MEDIA_ENV_UPDATE') {
			let changed = false;
			if (data.colorScheme === 'dark' || data.colorScheme === 'light') {
				if (data.colorScheme !== this.hostColorScheme) {
					this.hostColorScheme = data.colorScheme;
					changed = true;
				}
			}
			if (
				data.reducedMotion === 'reduce' ||
				data.reducedMotion === 'no-preference'
			) {
				if (data.reducedMotion !== this.hostReducedMotion) {
					this.hostReducedMotion = data.reducedMotion;
					changed = true;
				}
			}
			if (data.forcedColors === 'active' || data.forcedColors === 'none') {
				if (data.forcedColors !== this.hostForcedColors) {
					this.hostForcedColors = data.forcedColors;
					changed = true;
				}
			}
			if (
				data.prefersContrast === 'no-preference' ||
				data.prefersContrast === 'more' ||
				data.prefersContrast === 'less' ||
				data.prefersContrast === 'custom'
			) {
				if (data.prefersContrast !== this.hostPrefersContrast) {
					this.hostPrefersContrast = data.prefersContrast;
					changed = true;
				}
			}
			if (
				data.prefersReducedTransparency === 'reduce' ||
				data.prefersReducedTransparency === 'no-preference'
			) {
				if (
					data.prefersReducedTransparency !==
					this.hostPrefersReducedTransparency
				) {
					this.hostPrefersReducedTransparency = data.prefersReducedTransparency;
					changed = true;
				}
			}
			if (
				data.invertedColors === 'inverted' ||
				data.invertedColors === 'none'
			) {
				if (data.invertedColors !== this.hostInvertedColors) {
					this.hostInvertedColors = data.invertedColors;
					changed = true;
				}
			}
			if (
				data.colorGamut === 'srgb' ||
				data.colorGamut === 'p3' ||
				data.colorGamut === 'rec2020'
			) {
				if (data.colorGamut !== this.hostColorGamut) {
					this.hostColorGamut = data.colorGamut;
					changed = true;
				}
			}
			if (data.hover === 'hover' || data.hover === 'none') {
				if (data.hover !== this.hostHover) {
					this.hostHover = data.hover;
					changed = true;
				}
			}
			if (data.anyHover === 'hover' || data.anyHover === 'none') {
				if (data.anyHover !== this.hostAnyHover) {
					this.hostAnyHover = data.anyHover;
					changed = true;
				}
			}
			if (
				data.pointer === 'fine' ||
				data.pointer === 'coarse' ||
				data.pointer === 'none'
			) {
				if (data.pointer !== this.hostPointer) {
					this.hostPointer = data.pointer;
					changed = true;
				}
			}
			if (
				data.anyPointer === 'fine' ||
				data.anyPointer === 'coarse' ||
				data.anyPointer === 'none'
			) {
				if (data.anyPointer !== this.hostAnyPointer) {
					this.hostAnyPointer = data.anyPointer;
					changed = true;
				}
			}
			const rawWidth = Number(data.width);
			const rawHeight = Number(data.height);
			const rawDpr = Number(data.dpr ?? data.devicePixelRatio);
			const width =
				Number.isFinite(rawWidth) && rawWidth > 0 ? Math.round(rawWidth) : 0;
			const height =
				Number.isFinite(rawHeight) && rawHeight > 0 ? Math.round(rawHeight) : 0;
			const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : undefined;
			if (width > 0 && height > 0) {
				if (
					width !== this.lastViewportWidth ||
					height !== this.lastViewportHeight
				) {
					this.lastViewportWidth = width;
					this.lastViewportHeight = height;
					this.hasAuthoritativeViewport = true;
					changed = true;
				}
			}
			if (dpr !== undefined && dpr !== this.lastViewportDpr) {
				this.lastViewportDpr = dpr;
				changed = true;
			}
			if (width > 0 && height > 0) {
				this.domBridge?.setViewport(width, height, dpr);
			}
			const mediaEnv: Parameters<
				NonNullable<VdomWorkerRuntime['styleEngine']>['setMediaEnv']
			>[0] = {
				dpr: this.lastViewportDpr,
				colorScheme: this.hostColorScheme,
				reducedMotion: this.hostReducedMotion,
				forcedColors: this.hostForcedColors,
				prefersContrast: this.hostPrefersContrast,
				prefersReducedTransparency: this.hostPrefersReducedTransparency,
				invertedColors: this.hostInvertedColors,
				colorGamut: this.hostColorGamut,
				hover: this.hostHover,
				anyHover: this.hostAnyHover,
				pointer: this.hostPointer,
				anyPointer: this.hostAnyPointer,
			};
			if (width > 0) mediaEnv.width = width;
			if (height > 0) mediaEnv.height = height;
			this.styleEngine?.setMediaEnv(mediaEnv);
			if (
				changed &&
				this.initialized &&
				this.doc &&
				!this.doc.isDisposed &&
				!this.disposed
			) {
				this.notifyMediaQueryLists();
				this.emitPageMeta();
				this.flushMutations();
			}
			return;
		}
		if (customKind === 'WEBSTORE_API_RESULT') {
			const requestId = Number(data.requestId);
			const pending = this.pendingWebStoreCalls.get(requestId);
			if (!pending) return;
			this.pendingWebStoreCalls.delete(requestId);
			if (typeof data.error === 'string' && data.error) {
				pending.resolve({ error: data.error, result: data.result });
			} else {
				pending.resolve({ value: data.value });
			}
			return;
		}
		if (customKind === 'WEBSTORE_EVENT') {
			const eventName = typeof data.event === 'string' ? data.event : '';
			const listeners = this.webStoreEventListeners.get(eventName);
			if (listeners && listeners.size > 0) {
				if (listeners.size === 1) {
					const fn = listeners.values().next().value;
					if (fn) {
						try {
							fn(data.detail);
						} catch {
							// Ignore guest listener errors.
						}
					}
				} else {
					for (const fn of Array.from(listeners)) {
						try {
							fn(data.detail);
						} catch {
							// Ignore guest listener errors.
						}
					}
				}
				this.flushMutations();
			}
			return;
		}
		if (customKind === 'LOCAL_STORAGE_WRITE') {
			const targetOrigin =
				typeof data.origin === 'string' && data.origin
					? data.origin
					: this.origin;
			if (!targetOrigin || targetOrigin === 'null') return;
			const key = typeof data.key === 'string' ? data.key : null;
			const value = typeof data.value === 'string' ? data.value : null;
			let bucket = this.originLocalStorage.get(targetOrigin);
			if (!bucket) {
				bucket = new Map<string, string>();
				this.originLocalStorage.set(targetOrigin, bucket);
			}
			if (key === null) {
				bucket.clear();
			} else if (value === null) {
				bucket.delete(key);
			} else {
				bucket.set(key, value);
			}
			if (this.realm && targetOrigin === this.origin) {
				const virtualStore = this.realm.environment.localStorage;
				this.suppressLocalStorageSync = true;
				try {
					if (key === null) {
						virtualStore.clear();
					} else if (value === null) {
						virtualStore.removeItem(key);
					} else {
						virtualStore.setItem(key, value);
					}
				} finally {
					this.suppressLocalStorageSync = false;
				}
			}
			return;
		}
		if (customKind === 'FETCH_RESOURCE_RESULT') {
			const requestId = Number(data.requestId);
			const pending = this.pendingResourceFetches.get(requestId);
			if (!pending) return;
			this.pendingResourceFetches.delete(requestId);
			if (data.ok === false) {
				pending.reject(
					new Error(
						typeof data.error === 'string'
							? data.error
							: 'Resource fetch failed',
					),
				);
				return;
			}
			if (typeof data.text === 'string') {
				pending.resolve(data.text);
			} else if (data.bytes instanceof ArrayBuffer) {
				pending.resolve(dialogDecoder.decode(new Uint8Array(data.bytes)));
			} else if (ArrayBuffer.isView(data.bytes)) {
				const v = data.bytes as ArrayBufferView;
				pending.resolve(
					dialogDecoder.decode(
						new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
					),
				);
			} else {
				pending.resolve('');
			}
			return;
		}
		if (customKind === 'FETCH_BINARY_RESOURCE_RESULT') {
			const requestId = Number(data.requestId);
			const pending = this.pendingBinaryResourceFetches.get(requestId);
			if (!pending) return;
			this.pendingBinaryResourceFetches.delete(requestId);
			if (data.ok === false || typeof data.error === 'string') {
				pending.reject(
					new Error(
						typeof data.error === 'string'
							? data.error
							: 'Binary resource fetch failed',
					),
				);
				return;
			}
			const rawResult = (
				data.result && typeof data.result === 'object' ? data.result : data
			) as Record<string, unknown>;
			const rawBody = rawResult.body;
			const body =
				rawBody instanceof Uint8Array
					? rawBody
					: rawBody instanceof ArrayBuffer
						? new Uint8Array(rawBody)
						: ArrayBuffer.isView(rawBody)
							? new Uint8Array(
									rawBody.buffer,
									rawBody.byteOffset,
									rawBody.byteLength,
								)
							: EMPTY_BYTES;
			const rawHeaders =
				rawResult.headers && typeof rawResult.headers === 'object'
					? (rawResult.headers as Record<string, string>)
					: {};
			pending.resolve({
				status: typeof rawResult.status === 'number' ? rawResult.status : 200,
				statusText:
					typeof rawResult.statusText === 'string'
						? rawResult.statusText
						: 'OK',
				url: typeof rawResult.url === 'string' ? rawResult.url : '',
				headers: rawHeaders,
				body,
			});
			return;
		}
		if (customKind === 'FETCH_STREAM_START') {
			const requestId = Number(data.requestId);
			const pending = this.pendingBinaryResourceFetches.get(requestId);
			if (!pending) return;
			this.pendingBinaryResourceFetches.delete(requestId);
			const rawResult = (
				data.result && typeof data.result === 'object' ? data.result : data
			) as Record<string, unknown>;
			const rawHeaders =
				rawResult.headers && typeof rawResult.headers === 'object'
					? (rawResult.headers as Record<string, string>)
					: {};
			const entry: {
				controller: ReadableStreamDefaultController<Uint8Array> | null;
				closed: boolean;
				cleanupSignal?: () => void;
			} = {
				controller: null,
				closed: false,
				cleanupSignal: pending.cleanupSignal,
			};
			this.pendingStreamFetches.set(requestId, entry);
			const bodyStream = new ReadableStream<Uint8Array>({
				start: (controller) => {
					entry.controller = controller;
				},
				cancel: () => {
					entry.closed = true;
					entry.cleanupSignal?.();
					entry.cleanupSignal = undefined;
					this.pendingStreamFetches.delete(requestId);
					if (!this.disposed) {
						this.send(
							WIRE_OP.CUSTOM,
							{
								kind: 'FETCH_STREAM_ABORT',
								type: 'FETCH_STREAM_ABORT',
								tabId: this.tabId,
								requestId,
							},
							'STOMP_FETCH_STREAM_ABORT',
						);
					}
				},
			});
			pending.resolve({
				status: typeof rawResult.status === 'number' ? rawResult.status : 200,
				statusText:
					typeof rawResult.statusText === 'string'
						? rawResult.statusText
						: 'OK',
				url: typeof rawResult.url === 'string' ? rawResult.url : '',
				headers: rawHeaders,
				body: EMPTY_BYTES,
				bodyStream,
			});
			return;
		}
		if (customKind === 'FETCH_STREAM_CHUNK') {
			const requestId = Number(data.requestId);
			const entry = this.pendingStreamFetches.get(requestId);
			if (!entry || entry.closed || !entry.controller) return;
			const rawChunk = data.chunk;
			const chunk =
				rawChunk instanceof Uint8Array
					? rawChunk
					: rawChunk instanceof ArrayBuffer
						? new Uint8Array(rawChunk)
						: ArrayBuffer.isView(rawChunk)
							? new Uint8Array(
									rawChunk.buffer,
									rawChunk.byteOffset,
									rawChunk.byteLength,
								)
							: null;
			if (chunk && chunk.byteLength > 0) {
				try {
					entry.controller.enqueue(chunk);
				} catch {
					entry.closed = true;
					this.pendingStreamFetches.delete(requestId);
				}
			}
			return;
		}
		if (customKind === 'FETCH_STREAM_END') {
			const requestId = Number(data.requestId);
			const entry = this.pendingStreamFetches.get(requestId);
			if (!entry) return;
			this.pendingStreamFetches.delete(requestId);
			entry.cleanupSignal?.();
			entry.cleanupSignal = undefined;
			if (!entry.closed && entry.controller) {
				entry.closed = true;
				try {
					entry.controller.close();
				} catch {
					// Already closed/cancelled.
				}
			}
			return;
		}
		if (customKind === 'FETCH_STREAM_ERROR') {
			const requestId = Number(data.requestId);
			const entry = this.pendingStreamFetches.get(requestId);
			if (!entry) return;
			this.pendingStreamFetches.delete(requestId);
			entry.cleanupSignal?.();
			entry.cleanupSignal = undefined;
			if (!entry.closed && entry.controller) {
				entry.closed = true;
				try {
					entry.controller.error(
						new Error(
							typeof data.error === 'string'
								? data.error
								: 'Stream fetch failed',
						),
					);
				} catch {
					// Already closed/errored.
				}
			}
			return;
		}
		if (customKind === 'OPENER_POST_MESSAGE') {
			const popupId = typeof data.popupId === 'string' ? data.popupId : '';
			const targetOrigin =
				typeof data.targetOrigin === 'string' ? data.targetOrigin : '*';
			const sourceOrigin =
				typeof data.sourceOrigin === 'string' ? data.sourceOrigin : 'null';
			if (
				targetOrigin === '*' ||
				targetOrigin === '/' ||
				targetOrigin === this.origin
			) {
				this.domBridge?.dispatchPopupMessage?.(
					popupId,
					data.data,
					sourceOrigin,
				);
			}
			return;
		}
		if (customKind === 'POPUP_POST_MESSAGE') {
			const targetOrigin =
				typeof data.targetOrigin === 'string' ? data.targetOrigin : '*';
			const sourceOrigin =
				typeof data.sourceOrigin === 'string' ? data.sourceOrigin : 'null';
			if (
				targetOrigin === '*' ||
				(targetOrigin === '/' && sourceOrigin === this.origin) ||
				targetOrigin === this.origin
			) {
				this.domBridge?.dispatchOpenerMessage?.(data.data, sourceOrigin);
			}
			return;
		}
		if (customKind === 'POPUP_CLOSE') {
			const popupId = typeof data.popupId === 'string' ? data.popupId : '';
			if (popupId) {
				this.domBridge?.notifyPopupClosed?.(popupId);
			}
			return;
		}
		if (customKind === 'POPUP_NAVIGATE') {
			const popupId = typeof data.popupId === 'string' ? data.popupId : '';
			const navUrl = typeof data.url === 'string' ? data.url : '';
			if (popupId && navUrl) {
				this.domBridge?.notifyPopupNavigated?.(popupId, navUrl);
			}
			return;
		}
		if (customKind === 'CHILD_FRAME_LOAD') {
			const nodeId = Number(data.nodeId);
			if (Number.isFinite(nodeId) && this.doc) {
				const iframeNode = this.doc.getNodeById(nodeId);
				if (iframeNode instanceof VirtualElement) {
					iframeNode.dispatchEvent(
						new VirtualEvent('load', { bubbles: false, cancelable: false }),
					);
				}
			}
			return;
		}
		if (customKind === 'SIBLING_FRAMES_UPDATE') {
			if (Array.isArray(data.siblingFrames)) {
				this.siblingFrames = normalizeSiblingFrames(data.siblingFrames);
			}
			return;
		}
		if (isWidgetBridgeEnvelope(data)) {
			if (data.kind === WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE) {
				const res = this.widgetRelay?.receiveFramePostMessage(
					data,
					this.origin,
				);
				if (res?.deliver && this.domBridge) {
					const source =
						data.direction === 'sibling-to-sibling'
							? (this.domBridge.getSiblingWindowProxy?.(data.nodeId) ?? null)
							: data.direction === 'parent-to-child'
								? (this.domBridge.getParentWindowProxy?.() ?? null)
								: (this.domBridge.getIFrameContentWindowById?.(data.nodeId) ??
									null);
					this.domBridge.dispatchMessage(
						res.data,
						res.origin,
						source,
						res.ports,
					);
				}
			} else {
				this.widgetRelay?.handlePortEnvelope(data);
			}
			return;
		}
		if (customKind === 'SET_OPENER') {
			this.hasOpener = Boolean(data.hasOpener);
			this.domBridge?.setHasOpener?.(this.hasOpener);
			return;
		}
		if (customKind === 'IMAGE_LOAD_STATE') {
			const nodeId = Number(data.nodeId);
			if (Number.isFinite(nodeId) && nodeId > 0) {
				this.domBridge?.syncHostImageState?.(nodeId, {
					loaded: Boolean(data.loaded),
					naturalWidth: (() => {
						const w = Number(data.naturalWidth);
						return Number.isFinite(w) && w > 0 ? w : 0;
					})(),
					naturalHeight: (() => {
						const h = Number(data.naturalHeight);
						return Number.isFinite(h) && h > 0 ? h : 0;
					})(),
					src: typeof data.src === 'string' ? data.src : undefined,
				});
			}
		}
	}

	private decodeDataUrlBytes(
		url: string,
	): { contentType: string; bytes: Uint8Array } | null {
		const commaIdx = url.indexOf(',');
		if (commaIdx < 5) return null;
		const meta = url.slice(5, commaIdx);
		const payload = url.slice(commaIdx + 1);
		let isBase64 = false;
		let contentType = '';
		const len = meta.length;
		let start = 0;
		while (start <= len) {
			const semi = meta.indexOf(';', start);
			const end = semi === -1 ? len : semi;
			let s = start;
			let e = end;
			while (s < e && isControlWs(meta.charCodeAt(s))) s++;
			while (e > s && isControlWs(meta.charCodeAt(e - 1))) e--;
			if (s < e) {
				if (
					e - s === 6 &&
					(meta.charCodeAt(s) | 32) === 98 &&
					(meta.charCodeAt(s + 1) | 32) === 97 &&
					(meta.charCodeAt(s + 2) | 32) === 115 &&
					(meta.charCodeAt(s + 3) | 32) === 101 &&
					meta.charCodeAt(s + 4) === 54 &&
					meta.charCodeAt(s + 5) === 52
				) {
					isBase64 = true;
				} else {
					const part = meta.slice(start, end);
					contentType = contentType ? `${contentType};${part}` : part;
				}
			}
			if (semi === -1) break;
			start = semi + 1;
		}
		if (!contentType) contentType = 'text/plain;charset=US-ASCII';
		if (isBase64) {
			try {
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
						contentType,
						bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
					};
				}
				const len = bin.length;
				const bytes = new Uint8Array(len);
				for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
				return { contentType, bytes };
			} catch {
				return null;
			}
		}
		let decoded = payload;
		if (payload.includes('%')) {
			try {
				decoded = decodeURIComponent(payload);
			} catch {
				// Keep raw payload if percent-encoding is partial.
			}
		}
		return { contentType, bytes: encodeWorkerAsciiOrUtf8(decoded) };
	}

	private async loadBinaryResource(
		url: string,
		init?: Parameters<WorkerBinaryFetchFn>[1],
	): Promise<WorkerBinaryFetchResult> {
		if (this.disposed) {
			throw new Error('VdomWorkerRuntime is disposed');
		}
		if (url.startsWith('blob:')) {
			const blob = this.domBridge?.resolveBlobUrl?.(url);
			if (blob) {
				const buf = await blob.arrayBuffer();
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: blob.type ? { 'content-type': blob.type } : {},
					body: new Uint8Array(buf),
				};
			}
			throw new Error(`Blob URL not found: ${url}`);
		}
		if (url.startsWith('data:')) {
			const decoded = this.decodeDataUrlBytes(url);
			if (decoded) {
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': decoded.contentType },
					body: decoded.bytes,
				};
			}
			throw new TypeError(`Invalid data URL: ${url}`);
		}
		let parsed: URL;
		try {
			parsed = new URL(url, this.url);
		} catch {
			throw new TypeError(`Invalid URL: ${url}`);
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			throw new TypeError(`Unsupported URL scheme: ${parsed.protocol}`);
		}
		const targetHref = parsed.href;
		if (this.fetchBinaryResourceCallback) {
			return this.fetchBinaryResourceCallback(targetHref, init);
		}
		if (!this.useWireFetch) {
			if (this.fetchResourceCallback) {
				const rawBody = init?.body;
				const text = await this.fetchResourceCallback(targetHref, {
					kind: 'fetch',
					method: init?.method,
					headers: init?.headers,
					body: typeof rawBody === 'string' ? rawBody : undefined,
				});
				return {
					status: 200,
					statusText: 'OK',
					url: targetHref,
					headers: {},
					body: getWorkerTextEncoder().encode(String(text ?? '')),
				};
			}
			throw new Error(
				`No fetchBinaryResource loader configured for ${targetHref}`,
			);
		}
		const requestId = this.nextResourceReqId++;
		return new Promise<WorkerBinaryFetchResult>((resolve, reject) => {
			const signal = init?.signal;
			const sendAbort = () => {
				if (this.pendingBinaryResourceFetches.has(requestId)) {
					this.pendingBinaryResourceFetches.delete(requestId);
				}
				const streamEntry = this.pendingStreamFetches.get(requestId);
				if (streamEntry) {
					this.pendingStreamFetches.delete(requestId);
					streamEntry.cleanupSignal?.();
					streamEntry.cleanupSignal = undefined;
					if (!streamEntry.closed && streamEntry.controller) {
						streamEntry.closed = true;
						try {
							const abortErr = new Error('The operation was aborted.');
							abortErr.name = 'AbortError';
							streamEntry.controller.error(abortErr);
						} catch {
							// Already closed.
						}
					}
				}
				if (!this.disposed) {
					this.send(
						WIRE_OP.CUSTOM,
						{
							kind: 'FETCH_STREAM_ABORT',
							type: 'FETCH_STREAM_ABORT',
							tabId: this.tabId,
							requestId,
						},
						'STOMP_FETCH_STREAM_ABORT',
					);
				}
				const abortErr = new Error('The operation was aborted.');
				abortErr.name = 'AbortError';
				reject(abortErr);
			};
			if (signal?.aborted) {
				sendAbort();
				return;
			}
			const onAbort = signal ? () => sendAbort() : null;
			if (signal && onAbort) {
				signal.addEventListener('abort', onAbort, { once: true });
			}
			const cleanupSignal = () => {
				if (signal && onAbort) {
					signal.removeEventListener('abort', onAbort);
				}
			};
			this.pendingBinaryResourceFetches.set(requestId, {
				resolve: (res) => {
					if (!res.bodyStream) cleanupSignal();
					resolve(res);
				},
				reject: (err) => {
					cleanupSignal();
					reject(err);
				},
				cleanupSignal,
			});
			const fetchMsg: Record<string, unknown> = {
				kind: 'FETCH_BINARY_RESOURCE',
				type: 'FETCH_BINARY_RESOURCE',
				tabId: this.tabId,
				requestId,
				url: targetHref,
				method: init?.method ?? 'GET',
				headers: init?.headers,
				body: init?.body,
			};
			if (init?.stream) fetchMsg.stream = true;
			this.send(WIRE_OP.CUSTOM, fetchMsg, 'STOMP_FETCH_BINARY_RESOURCE');
		});
	}

	private loadResource(
		url: string,
		init?: VdomResourceRequestInit,
	): Promise<string> {
		if (this.disposed) {
			return Promise.reject(new Error('VdomWorkerRuntime is disposed'));
		}
		if (url.startsWith('blob:')) {
			const blob = this.domBridge?.resolveBlobUrl?.(url);
			if (blob) {
				return blob.text();
			}
			return Promise.reject(new Error(`Blob URL not found: ${url}`));
		}
		if (url.startsWith('data:')) {
			const decoded = this.decodeDataUrlBytes(url);
			if (decoded) {
				return Promise.resolve(dialogDecoder.decode(decoded.bytes));
			}
			return Promise.reject(new TypeError(`Invalid data URL: ${url}`));
		}
		let parsed: URL;
		try {
			parsed = new URL(url, this.url);
		} catch {
			return Promise.reject(new TypeError(`Invalid URL: ${url}`));
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return Promise.reject(
				new TypeError(`Unsupported URL scheme: ${parsed.protocol}`),
			);
		}
		const targetHref = parsed.href;
		if (this.fetchResourceCallback) {
			return Promise.resolve(this.fetchResourceCallback(targetHref, init));
		}
		if (!this.useWireFetch) {
			if (this.fetchBinaryResourceCallback) {
				return this.fetchBinaryResourceCallback(targetHref, {
					method: init?.method,
					headers: init?.headers,
					body: init?.body,
				}).then((res) => dialogDecoder.decode(res.body));
			}
			return Promise.reject(
				new Error(`No fetchResource loader configured for ${targetHref}`),
			);
		}
		const requestId = this.nextResourceReqId++;
		return new Promise<string>((resolve, reject) => {
			this.pendingResourceFetches.set(requestId, { resolve, reject });
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'FETCH_RESOURCE',
					tabId: this.tabId,
					requestId,
					url: targetHref,
					resourceKind: init?.kind ?? 'fetch',
					method: init?.method ?? 'GET',
					headers: init?.headers,
					body: init?.body,
				},
				'STOMP_FETCH_RESOURCE',
			);
		});
	}

	private emitNavigate(url: string, info?: WorkerNavigateInfo): void {
		if (this.disposed) return;
		if (isJavascriptUrl(url)) {
			const targetLower = (info?.target ?? '').trim().toLowerCase();
			if (!targetLower || targetLower === '_self') {
				const jsCode = decodeJavascriptUrlBody(url);
				if (jsCode.trim()) {
					try {
						this.realm?.evaluate(`${jsCode}\n;undefined;`);
					} catch (err) {
						this.reportGuestScriptError(err, url);
					}
				}
			}
			return;
		}
		const method = info?.method ?? 'GET';
		const navMsg: Record<string, unknown> = {
			tabId: this.tabId,
			url,
			method,
		};
		if (info?.body !== undefined) navMsg.body = info.body;
		if (info?.contentType !== undefined) navMsg.contentType = info.contentType;
		if (info?.target !== undefined) navMsg.target = info.target;
		if (info?.targetNodeId !== undefined)
			navMsg.targetNodeId = info.targetNodeId;
		this.send(WIRE_OP.NAVIGATE, navMsg, 'STOMP_NAVIGATE');
	}

	private findZeroDelayMetaRefresh(): string | null {
		if (!this.doc) return null;
		const baseUrl =
			this.doc.baseURI && this.doc.baseURI !== 'about:blank'
				? this.doc.baseURI
				: this.url;
		const metas = this.doc.getElementsByTagName('meta');
		const isWs = (c: number) =>
			c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
		for (let i = 0; i < metas.length; i++) {
			const meta = metas[i];
			const rawEq = meta.getAttribute('http-equiv');
			if (!rawEq) continue;
			let ea = 0;
			let eb = rawEq.length;
			while (ea < eb && rawEq.charCodeAt(ea) <= 32) ea++;
			while (eb > ea && rawEq.charCodeAt(eb - 1) <= 32) eb--;
			if (
				eb - ea !== 7 ||
				(rawEq.charCodeAt(ea) | 32) !== 114 ||
				(rawEq.charCodeAt(ea + 1) | 32) !== 101 ||
				(rawEq.charCodeAt(ea + 2) | 32) !== 102 ||
				(rawEq.charCodeAt(ea + 3) | 32) !== 114 ||
				(rawEq.charCodeAt(ea + 4) | 32) !== 101 ||
				(rawEq.charCodeAt(ea + 5) | 32) !== 115 ||
				(rawEq.charCodeAt(ea + 6) | 32) !== 104
			)
				continue;
			let p: { tagName?: string; parentNode?: unknown } | null =
				meta.parentNode as { tagName?: string; parentNode?: unknown } | null;
			let inNoscript = false;
			while (p) {
				if (
					typeof p.tagName === 'string' &&
					p.tagName.length === 8 &&
					(p.tagName === 'noscript' || p.tagName.toLowerCase() === 'noscript')
				) {
					inNoscript = true;
					break;
				}
				p = p.parentNode as {
					tagName?: string;
					parentNode?: unknown;
				} | null;
			}
			if (inNoscript) continue;
			const value = meta.getAttribute('content') ?? '';
			const len = value.length;
			let idx = 0;
			while (idx < len && isWs(value.charCodeAt(idx))) idx++;
			const timeStart = idx;
			while (idx < len) {
				const c = value.charCodeAt(idx);
				if (c === 59 || c === 44 || isWs(c)) break;
				idx++;
			}
			let delay = 0;
			let hasDigit = false;
			for (let k = timeStart; k < idx; k++) {
				const d = value.charCodeAt(k) - 48;
				if (d < 0 || d > 9) break;
				hasDigit = true;
				delay = delay * 10 + d;
				if (delay !== 0) break;
			}
			if (!hasDigit || delay !== 0) continue;
			while (idx < len && isWs(value.charCodeAt(idx))) idx++;
			if (idx >= len) continue;
			const sep = value.charCodeAt(idx);
			if (sep === 59 || sep === 44) idx++;
			while (idx < len && isWs(value.charCodeAt(idx))) idx++;
			if (idx >= len) continue;
			if (
				idx + 3 <= len &&
				(value.charCodeAt(idx) | 32) === 117 &&
				(value.charCodeAt(idx + 1) | 32) === 114 &&
				(value.charCodeAt(idx + 2) | 32) === 108
			) {
				let j = idx + 3;
				while (j < len && isWs(value.charCodeAt(j))) j++;
				if (j < len && value.charCodeAt(j) === 61) {
					idx = j + 1;
					while (idx < len && isWs(value.charCodeAt(idx))) idx++;
				}
			}
			let start = idx;
			let end = len;
			if (start < end) {
				const q = value.charCodeAt(start);
				if (q === 34 || q === 39) {
					start++;
					const close = value.indexOf(q === 34 ? '"' : "'", start);
					if (close !== -1) end = close;
				}
			}
			while (start < end && value.charCodeAt(start) <= 0x20) start++;
			while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
			if (start === end) continue;
			const rawTarget = value.slice(start, end);
			try {
				const resolved = new URL(rawTarget, baseUrl);
				if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
					continue;
				}
				if (resolved.href === this.url) continue;
				return resolved.href;
			} catch {
				continue;
			}
		}
		return null;
	}

	private emitPageMeta(): void {
		if (this.disposed || !this.doc) return;
		const baseUrl =
			this.doc.baseURI && this.doc.baseURI !== 'about:blank'
				? this.doc.baseURI
				: this.url;
		let icon: string | null = null;
		let touchIcon: string | null = null;
		const links = this.doc.getElementsByTagName('link');
		for (let i = 0; i < links.length; i++) {
			const link = links[i];
			const relRaw = link.getAttribute('rel');
			if (!relRaw || relRaw.length < 4) continue;
			let isIcon = false;
			switch (relRaw) {
				case 'stylesheet':
				case 'preload':
				case 'preconnect':
				case 'dns-prefetch':
				case 'modulepreload':
				case 'canonical':
				case 'manifest':
				case 'alternate':
				case 'prefetch':
				case 'mask-icon':
					continue;
				case 'icon':
				case 'shortcut icon':
					isIcon = true;
					break;
				case 'apple-touch-icon':
					break;
				default: {
					const relLower = relRaw.toLowerCase();
					if (!relLower.includes('icon')) continue;
					isIcon = hasRelToken(relLower, 'icon');
					if (!isIcon && !hasRelToken(relLower, 'apple-touch-icon')) continue;
					break;
				}
			}
			const href = (link.getAttribute('href') ?? '').trim();
			if (!href) continue;
			const resolved = resolveUrlAgainst(href, baseUrl);
			if (!resolved) continue;
			if (isIcon) {
				icon = resolved;
				break;
			}
			if (!touchIcon) {
				touchIcon = resolved;
			}
		}
		const nextIcon = icon ?? touchIcon;

		let nextDescription: string | null = null;
		let nextThemeColor: string | null = null;
		let nextPageColorScheme: string | null = null;
		const realmMatchMedia = (
			this.realm?.globalThis as
				{ matchMedia?: (q: string) => { matches?: boolean } } | undefined
		)?.matchMedia;
		const evalMetaMedia = (media: string): boolean => {
			if (!media) return true;
			if (
				typeof realmMatchMedia === 'function' &&
				realmMatchMedia !== this.installedMatchMediaFn
			) {
				try {
					return Boolean(realmMatchMedia(media)?.matches);
				} catch {
					return false;
				}
			}
			return this.evaluateMediaQuery(media);
		};
		const metas = this.doc.getElementsByTagName('meta');
		for (let i = 0; i < metas.length; i++) {
			const meta = metas[i];
			const rawName = meta.getAttribute('name');
			if (!rawName || rawName.length < 11) continue;
			const trimmedName = rawName.trim();
			const tLen = trimmedName.length;
			if (tLen !== 11 && tLen !== 12) continue;
			const name = trimmedName.toLowerCase();
			if (name === 'description' && !nextDescription) {
				const content = (meta.getAttribute('content') ?? '').trim();
				if (content) {
					nextDescription = content;
				}
			} else if (name === 'theme-color' && nextThemeColor === null) {
				const content = (meta.getAttribute('content') ?? '').trim();
				if (content) {
					const media = (meta.getAttribute('media') ?? '').trim();
					if (evalMetaMedia(media)) {
						nextThemeColor = content;
					}
				}
			} else if (name === 'color-scheme' && nextPageColorScheme === null) {
				const content = (meta.getAttribute('content') ?? '').trim();
				if (content) {
					nextPageColorScheme = content;
				}
			}
		}
		if (!nextDescription) {
			for (let i = 0; i < metas.length; i++) {
				const meta = metas[i];
				const rawProp = meta.getAttribute('property');
				if (!rawProp || rawProp.length < 14) continue;
				const trimmedProp = rawProp.trim();
				if (trimmedProp.length !== 14) continue;
				const prop = trimmedProp.toLowerCase();
				if (prop === 'og:description') {
					const content = (meta.getAttribute('content') ?? '').trim();
					if (content) {
						nextDescription = content;
						break;
					}
				}
			}
		}

		if (
			nextIcon === this.lastEmittedIcon &&
			nextDescription === this.lastEmittedDescription &&
			nextThemeColor === this.lastEmittedThemeColor &&
			nextPageColorScheme === this.lastEmittedPageColorScheme
		) {
			return;
		}
		this.lastEmittedIcon = nextIcon;
		this.lastEmittedDescription = nextDescription;
		this.lastEmittedThemeColor = nextThemeColor;
		this.lastEmittedPageColorScheme = nextPageColorScheme;
		this.send(
			WIRE_OP.CUSTOM,
			{
				kind: 'PAGE_META',
				type: 'PAGE_META',
				tabId: this.tabId,
				icon: nextIcon,
				description: nextDescription,
				themeColor: nextThemeColor,
				pageColorScheme: nextPageColorScheme,
			},
			'STOMP_PAGE_META',
		);
	}

	private emitTitleChange(title: string): void {
		if (this.disposed) return;
		const next = String(title ?? '');
		if (next === this.lastEmittedTitle) return;
		this.lastEmittedTitle = next;
		this.send(
			WIRE_OP.CUSTOM,
			{
				kind: 'TITLE_CHANGE',
				type: 'TITLE_CHANGE',
				tabId: this.tabId,
				title: next,
			},
			'STOMP_TITLE_CHANGE',
		);
	}

	private emitOpen(req: WorkerOpenRequest): void {
		if (this.disposed) return;
		if (isJavascriptUrl(req.url)) return;
		const popupId =
			typeof req.popupId === 'string' && req.popupId ? req.popupId : undefined;
		const openMsg: Record<string, unknown> = {
			kind: 'WINDOW_OPEN',
			tabId: this.tabId,
			url: req.url,
			target: req.target,
			features: req.features,
			noopener: req.noopener,
			noreferrer: req.noreferrer,
		};
		if (popupId) openMsg.popupId = popupId;
		this.send(WIRE_OP.CUSTOM, openMsg, 'STOMP_WINDOW_OPEN');
	}

	private bindRealmDomBridge(): void {
		if (!this.realm || !this.doc || !this.styleEngine) return;
		if (this.domBridge) {
			try {
				this.domBridge.dispose();
			} catch {
				// Ignore domBridge teardown errors during navigation reset.
			}
			this.domBridge = null;
		}
		this.windowObject = null;
		this.windowDispatchEvent = null;
		this.currentScriptStack.length = 0;

		const bridgeFetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			const rawUrl =
				typeof input === 'string'
					? input
					: input instanceof URL
						? input.href
						: input.url;
			const resolved = resolveUrlAgainst(rawUrl, this.url);
			const rawHeaders = init?.headers;
			let headers: Record<string, string> | undefined;
			if (rawHeaders) {
				if (rawHeaders instanceof Headers) {
					const h: Record<string, string> = {};
					rawHeaders.forEach((v, k) => {
						h[k] = v;
					});
					headers = h;
				} else if (Array.isArray(rawHeaders)) {
					const h: Record<string, string> = {};
					for (let i = 0; i < rawHeaders.length; i++) {
						const pair = rawHeaders[i];
						h[pair[0]] = pair[1];
					}
					headers = h;
				} else {
					headers = rawHeaders as Record<string, string>;
				}
			}
			const rawBody = init?.body;
			const bodyText = await this.loadResource(resolved, {
				kind: 'fetch',
				method: init?.method ?? 'GET',
				headers,
				body: typeof rawBody === 'string' ? rawBody : undefined,
			});
			return new Response(bodyText, { status: 200 });
		}) as typeof fetch;

		const handleSyncDialog = (req: WorkerDialogRequest) => {
			if (this.dialogBuffer && canAtomicsWait()) {
				const ctrl = new Int32Array(this.dialogBuffer, 0, 16);
				const payload = new Uint8Array(
					this.dialogBuffer,
					SYNC_DIALOG_HEADER_BYTES,
				);
				Atomics.store(ctrl, SYNC_DIALOG_IDX_STATE, SYNC_DIALOG_STATE.WAITING);
				Atomics.store(ctrl, SYNC_DIALOG_IDX_RESULT_LEN, 0);
				this.send(
					WIRE_OP.SYNC_DIALOG,
					{
						tabId: this.tabId,
						type: req.type,
						message: req.message,
						defaultValue: req.defaultValue,
					},
					'STOMP_SYNC_DIALOG',
				);
				const waitRes = Atomics.wait(
					ctrl,
					SYNC_DIALOG_IDX_STATE,
					SYNC_DIALOG_STATE.WAITING,
					30000,
				);
				const state = Atomics.load(ctrl, SYNC_DIALOG_IDX_STATE);
				if (waitRes === 'timed-out' || state === SYNC_DIALOG_STATE.WAITING) {
					return req.type === 'confirm'
						? false
						: req.type === 'prompt'
							? null
							: undefined;
				}
				if (req.type === 'alert') return undefined;
				if (req.type === 'confirm') return state === SYNC_DIALOG_STATE.OK;
				if (state !== SYNC_DIALOG_STATE.OK) return null;
				const len = Math.max(
					0,
					Math.min(
						Atomics.load(ctrl, SYNC_DIALOG_IDX_RESULT_LEN),
						payload.byteLength,
					),
				);
				if (len === 0) return '';
				const copy = new Uint8Array(len);
				copy.set(payload.subarray(0, len));
				return dialogDecoder.decode(copy);
			}
			if (this.onSyncDialogCallback) {
				return this.onSyncDialogCallback(req);
			}
			return req.type === 'confirm'
				? false
				: req.type === 'prompt'
					? null
					: undefined;
		};

		const syncLayout = canAtomicsWait()
			? (nodeId: number): VirtualGeometryMetrics | null => {
					if (!this.syncLayoutBuffer || this.disposed) return null;
					this.flushMutationsOrSheets();
					const ctrl = new Int32Array(this.syncLayoutBuffer, 0, 16);
					const payload = new Uint8Array(
						this.syncLayoutBuffer,
						SYNC_LAYOUT_HEADER_BYTES,
					);
					Atomics.store(ctrl, SYNC_LAYOUT_IDX_LEN, 0);
					Atomics.store(ctrl, SYNC_LAYOUT_IDX_STATE, SYNC_LAYOUT_STATE.WAITING);
					this.send(
						WIRE_OP.SYNC_LAYOUT,
						{ tabId: this.tabId, nodeId },
						'STOMP_SYNC_LAYOUT',
					);
					const waitRes = Atomics.wait(
						ctrl,
						SYNC_LAYOUT_IDX_STATE,
						SYNC_LAYOUT_STATE.WAITING,
						50,
					);
					const state = Atomics.load(ctrl, SYNC_LAYOUT_IDX_STATE);
					if (waitRes === 'timed-out' || state !== SYNC_LAYOUT_STATE.READY) {
						return null;
					}
					const len = Math.max(
						0,
						Math.min(
							Atomics.load(ctrl, SYNC_LAYOUT_IDX_LEN),
							payload.byteLength,
						),
					);
					if (len === 0) return null;
					const copy = new Uint8Array(len);
					copy.set(payload.subarray(0, len));
					try {
						const parsed = JSON.parse(
							dialogDecoder.decode(copy),
						) as Partial<VirtualGeometryMetrics> | null;
						if (!parsed || typeof parsed !== 'object') return null;
						return parsed as VirtualGeometryMetrics;
					} catch {
						return null;
					}
				}
			: undefined;

		const mediaBridge: WorkerMediaBridge & {
			presentBitmap(nodeId: number, bitmap: ImageBitmap): void;
		} = {
			sendMediaCommand: (cmd, transfer) => {
				if (this.disposed) return;
				this.flushMutations();
				if (this.useWireProtocol) {
					sendWireFrame(this.wireTarget, WIRE_OP.MEDIA_CMD, cmd);
					return;
				}
				try {
					this.wireTarget.postMessage(
						{
							type: 'STOMP_MEDIA_CMD',
							tabId: this.tabId,
							...cmd,
						},
						transfer,
					);
				} catch {
					// Guard against DataCloneError or detached buffers crashing the worker.
				}
			},
			presentBitmap: (nodeId, bitmap) => {
				if (this.disposed) {
					try {
						(bitmap as { close?: () => void })?.close?.();
					} catch {
						// Ignore closed bitmap errors.
					}
					return;
				}
				if (
					this.useWireProtocol &&
					bitmap &&
					typeof bitmap === 'object' &&
					'_rgba' in bitmap
				) {
					const hostBitmap = bitmap as unknown as {
						width: number;
						height: number;
						_rgba?: Uint8Array | null;
						close?: () => void;
					};
					const rgba = hostBitmap._rgba;
					if (
						rgba instanceof Uint8Array &&
						rgba.byteLength > 0 &&
						hostBitmap.width > 0 &&
						hostBitmap.height > 0
					) {
						mediaBridge.sendCanvasFrame?.(
							nodeId,
							hostBitmap.width,
							hostBitmap.height,
							rgba,
						);
					}
					try {
						hostBitmap.close?.();
					} catch {
						// Ignore closed bitmap errors.
					}
					return;
				}
				this.flushMutations();
				try {
					this.wireTarget.postMessage(
						{
							opcode: WIRE_OP.CANVAS_FRAME,
							tabId: this.tabId,
							nodeId,
							bitmap,
						},
						[bitmap],
					);
				} catch {
					try {
						(bitmap as { close?: () => void })?.close?.();
					} catch {
						// Ignore closed bitmap errors.
					}
				}
			},
			sendCanvasFrame: (nodeId, width, height, pixels) => {
				if (this.disposed) return;
				this.flushMutations();
				const cleanPixels =
					pixels.byteOffset === 0 &&
					pixels.byteLength === pixels.buffer.byteLength
						? pixels
						: pixels.slice();
				if (this.useWireProtocol) {
					sendWireFrame(this.wireTarget, WIRE_OP.CANVAS_FRAME, {
						nodeId,
						width,
						height,
						pixels: cleanPixels,
					});
					return;
				}
				const transferBuf = cleanPixels.buffer as ArrayBuffer;
				try {
					this.wireTarget.postMessage(
						{
							type: 'STOMP_CANVAS_FRAME',
							tabId: this.tabId,
							nodeId,
							width,
							height,
							pixels: cleanPixels,
						},
						[transferBuf],
					);
				} catch {
					// Guard against DataCloneError or detached buffers crashing the worker.
				}
			},
			onMediaEvent: (cb) => {
				this.mediaEventListeners.add(cb);
				return () => {
					this.mediaEventListeners.delete(cb);
				};
			},
			onCanvasTransfer: (cb) => {
				this.canvasTransferListeners.add(cb);
				return () => {
					this.canvasTransferListeners.delete(cb);
				};
			},
			getTransferredCanvas: (nodeId) =>
				this.transferredCanvases.get(nodeId) ?? null,
		};

		const wsBridge: WorkerWebSocketBridge = {
			open: (wsId, url, protocols) => {
				if (this.disposed) return;
				this.send(
					WIRE_OP.WS_CMD,
					{
						op: 'ws_open',
						tabId: this.tabId,
						wsId,
						url,
						protocols,
					},
					'STOMP_WS_CMD',
				);
			},
			send: (wsId, data) => {
				if (this.disposed) return;
				if (
					data instanceof ArrayBuffer ||
					data instanceof Uint8Array ||
					ArrayBuffer.isView(data)
				) {
					let transferBuf: ArrayBuffer;
					if (data instanceof ArrayBuffer) {
						transferBuf = data;
					} else if (
						data.byteOffset === 0 &&
						data.byteLength === data.buffer.byteLength &&
						data.buffer instanceof ArrayBuffer
					) {
						transferBuf = data.buffer;
					} else {
						const copy = new Uint8Array(data.byteLength);
						copy.set(
							new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
						);
						transferBuf = copy.buffer;
					}
					try {
						this.wireTarget.postMessage(
							{
								opcode: WIRE_OP.WS_CMD,
								type: 'STOMP_WS_CMD',
								op: 'ws_send',
								tabId: this.tabId,
								wsId,
								data: transferBuf,
							},
							[transferBuf],
						);
					} catch {
						// Guard against DataCloneError or detached buffers crashing the worker.
					}
					return;
				}
				this.send(
					WIRE_OP.WS_CMD,
					{
						op: 'ws_send',
						tabId: this.tabId,
						wsId,
						data,
					},
					'STOMP_WS_CMD',
				);
			},
			close: (wsId, code, reason) => {
				if (this.disposed) return;
				this.send(
					WIRE_OP.WS_CMD,
					{
						op: 'ws_close',
						tabId: this.tabId,
						wsId,
						code,
						reason,
					},
					'STOMP_WS_CMD',
				);
			},
			onEvent: (cb) => {
				this.wsEventListeners.add(cb);
				return () => {
					this.wsEventListeners.delete(cb);
				};
			},
		};

		const hasBinaryFetch =
			Boolean(this.fetchBinaryResourceCallback) || this.useWireFetch;

		const bridgeOpts: Parameters<typeof bindWorkerDomToRealm>[1] = {
			doc: this.doc,
			styleEngine: this.styleEngine,
			geometryCache: this.geometryCache ?? undefined,
			getExtendedLayout: (nodeId) => this.hostExtendedLayout.get(nodeId),
			syncLayout,
			mediaBridge,
			url: this.url,
			origin: this.origin,
			initialCookies: this.initialCookies,
			fetchFn: bridgeFetch,
			binaryFetchFn: hasBinaryFetch
				? (url, init) => this.loadBinaryResource(url, init)
				: undefined,
			wsBridge,
			onNavigate: (nextUrl, info) => this.emitNavigate(nextUrl, info),
			onFormSubmit: (form, submitter) =>
				this.submitFormElement(form, submitter),
			onTitleChange: (title) => this.emitTitleChange(title),
			onUrlChange: (nextUrl, meta) => {
				if (this.disposed) return;
				if (isJavascriptUrl(nextUrl)) {
					this.doc?._setUrlAndOrigin(this.url, this.origin);
					return;
				}
				this.url = nextUrl;
				this.origin = deriveOrigin(nextUrl);
				const urlMsg: Record<string, unknown> = {
					kind: 'URL_CHANGE',
					type: 'URL_CHANGE',
					tabId: this.tabId,
					url: nextUrl,
				};
				if (meta?.replace) urlMsg.replace = true;
				this.send(WIRE_OP.CUSTOM, urlMsg, 'STOMP_URL_CHANGE');
				this.emitPageMeta();
			},
			onCookieChange: (cookie, rawCookie) => {
				if (this.disposed) return;
				this.initialCookies = cookie;
				const cookieMsg: Record<string, unknown> = {
					kind: 'COOKIE_CHANGE',
					type: 'COOKIE_CHANGE',
					tabId: this.tabId,
					cookie,
				};
				if (rawCookie !== undefined) cookieMsg.rawCookie = rawCookie;
				this.send(WIRE_OP.CUSTOM, cookieMsg, 'STOMP_COOKIE_CHANGE');
			},
			onAdSlot: (slot) => {
				if (this.disposed) return;
				this.pendingAdSlots.push({
					nodeId: slot.nodeId,
					selector: slot.selector,
					tagName: slot.tagName,
					id: slot.id,
					className: slot.className,
				});
				if (!this.isParsingHtml) {
					if (
						this.pendingMutationCount === 0 &&
						this.deferredMutationCmd === null
					) {
						this.drainPendingAdSlots();
					} else if (!this.flushScheduled) {
						this.scheduleMutationFlush();
					}
				}
			},
			onOpen: (req) => this.emitOpen(req),
			hasOpener: this.hasOpener,
			onOpenerPostMessage: (data, targetOrigin) => {
				if (this.disposed) return;
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: 'OPENER_POST_MESSAGE',
						type: 'OPENER_POST_MESSAGE',
						tabId: this.tabId,
						data,
						targetOrigin,
						sourceOrigin: this.origin,
					},
					'STOMP_OPENER_POST_MESSAGE',
				);
			},
			onPopupPostMessage: (popupId, data, targetOrigin) => {
				if (this.disposed) return;
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: 'POPUP_POST_MESSAGE',
						type: 'POPUP_POST_MESSAGE',
						tabId: this.tabId,
						popupId,
						data,
						targetOrigin,
						sourceOrigin: this.origin,
					},
					'STOMP_POPUP_POST_MESSAGE',
				);
			},
			onPopupClose: (popupId) => {
				if (this.disposed) return;
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: 'POPUP_CLOSE',
						type: 'POPUP_CLOSE',
						tabId: this.tabId,
						popupId,
					},
					'STOMP_POPUP_CLOSE',
				);
			},
			onPopupFocus: (popupId) => {
				if (this.disposed) return;
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: 'POPUP_FOCUS',
						type: 'POPUP_FOCUS',
						tabId: this.tabId,
						popupId,
					},
					'STOMP_POPUP_FOCUS',
				);
			},
			onPopupNavigate: (popupId, navUrl) => {
				if (this.disposed) return;
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: 'POPUP_NAVIGATE',
						type: 'POPUP_NAVIGATE',
						tabId: this.tabId,
						popupId,
						url: navUrl,
					},
					'STOMP_POPUP_NAVIGATE',
				);
			},
			onClose: () => {
				if (this.disposed) return;
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: 'POPUP_CLOSE',
						type: 'POPUP_CLOSE',
						tabId: this.tabId,
					},
					'STOMP_POPUP_CLOSE',
				);
			},
			onPostMessage: (data, targetOrigin) => {
				const resolvedTargetOrigin = targetOrigin || '*';
				if (!this.isChildFrame && !this.disposed) {
					this.send(
						WIRE_OP.CUSTOM,
						{
							kind: 'FRAME_MESSAGE',
							type: 'FRAME_MESSAGE',
							tabId: this.tabId,
							data,
							targetOrigin: resolvedTargetOrigin,
						},
						'STOMP_FRAME_MESSAGE',
					);
				}
				const sent = this.postToPeer('host', data, resolvedTargetOrigin);
				if (!sent && this.domBridge) {
					this.domBridge.dispatchMessage(data, this.origin);
				}
			},
			isChildFrame: this.isChildFrame,
			onFlushMutations: () => this.flushMutations(),
			onObserveLayout: (nodeId, observe) => {
				if (this.disposed || !Number.isFinite(nodeId) || nodeId <= 0) return;
				if (observe) {
					this.flushMutationsOrSheets();
				}
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: observe ? 'OBSERVE_LAYOUT' : 'UNOBSERVE_LAYOUT',
						type: observe ? 'OBSERVE_LAYOUT' : 'UNOBSERVE_LAYOUT',
						nodeId,
					},
					observe ? 'OBSERVE_LAYOUT' : 'UNOBSERVE_LAYOUT',
				);
			},
			parentOrigin: this.parentOrigin,
			windowName: this.windowName,
			referrer: this.referrer,
			ancestorOrigins: this.ancestorOrigins,
			getSiblingFrames: () => this.siblingFrames,
			onSiblingPostMessage: (
				targetNodeId,
				targetFrameName,
				message,
				targetOriginOrOptions,
				transfer,
			) => {
				if (!this.isChildFrame || !this.widgetRelay) return;
				this.widgetRelay.sendFramePostMessage({
					direction: 'sibling-to-sibling',
					nodeId: this.childFrameNodeId,
					targetNodeId,
					targetFrameName,
					message,
					sourceOrigin: this.origin,
					targetOriginOrOptions,
					transfer,
				});
			},
			onIFramePostMessage: (
				nodeId,
				message,
				targetOriginOrOptions,
				transfer,
			) => {
				if (this.disposed || !this.widgetRelay) return false;
				let entry = this.iframeNodes.get(nodeId);
				if (!entry) {
					const node = this.doc?.getNodeById(nodeId);
					if (node instanceof VirtualElement && node.localName === 'iframe') {
						entry = {
							src: node.getAttribute('src') ?? '',
							srcdoc: node.getAttribute('srcdoc') ?? '',
							name: node.getAttribute('name') ?? '',
							emitted: false,
						};
						this.iframeNodes.set(nodeId, entry);
					}
				}
				if (!entry) return false;
				if (!entry.emitted) {
					const parsed = parsePostMessageArgs(targetOriginOrOptions, transfer);
					let queue = this.pendingIFramePostMessages.get(nodeId);
					if (!queue) {
						queue = [];
						this.pendingIFramePostMessages.set(nodeId, queue);
					}
					if (
						queue.length < VdomWorkerRuntime.MAX_PENDING_IFRAME_POST_MESSAGES
					) {
						queue.push({
							message: safeCloneWidgetPayload(message),
							sourceOrigin: this.origin,
							targetOriginOrOptions: parsed.targetOrigin,
							transfer:
								parsed.transfer.length > 0
									? Array.from(parsed.transfer)
									: undefined,
						});
					}
					return true;
				}
				this.widgetRelay.sendFramePostMessage({
					direction: 'parent-to-child',
					nodeId,
					message,
					sourceOrigin: this.origin,
					targetOriginOrOptions,
					transfer,
				});
				return true;
			},
			onChildFrameDocumentWrite: (nodeId, html) => {
				if (this.disposed) return;
				const node = this.doc?.getNodeById(nodeId);
				const name =
					node instanceof VirtualElement
						? (node.getAttribute('name') ?? '')
						: '';
				let entry = this.iframeNodes.get(nodeId);
				if (!entry) {
					entry = { src: '', srcdoc: html, name, emitted: false };
					this.iframeNodes.set(nodeId, entry);
				} else {
					entry.src = '';
					entry.srcdoc = html;
					if (name) entry.name = name;
				}
				if (entry.emitted || (node && node.isConnected)) {
					const wasEmitted = entry.emitted;
					this.flushMutationsOrSheets();
					entry.emitted = true;
					this.emitChildFrameNavigate(nodeId, entry);
					if (!wasEmitted) {
						this.flushPendingIFramePostMessages(nodeId);
					}
				}
			},
			onParentPostMessage: (message, targetOriginOrOptions, transfer) => {
				if (!this.isChildFrame || !this.widgetRelay) return;
				this.widgetRelay.sendFramePostMessage({
					direction: 'child-to-parent',
					nodeId: this.childFrameNodeId,
					message,
					sourceOrigin: this.origin,
					targetOriginOrOptions,
					transfer,
				});
			},
			createChildRealm: (_childUrl, childOrigin) => {
				const resolvedOrigin = childOrigin || this.origin;
				try {
					const childRealm = new StompRealm({
						id: `${this.tabId}:iframe-realm:${++this.childRealmSeq}`,
						origin: resolvedOrigin,
						allowSloppyScripts: true,
						debugHook: (event) => this.recordRealmDebugEvent(event),
						onLocalStorageChange: (key, _oldVal, newVal) =>
							this.handleGuestLocalStorageChange(resolvedOrigin, key, newVal),
					});
					this.seedRealmLocalStorage(childRealm, resolvedOrigin);
					return childRealm;
				} catch {
					return null;
				}
			},
			onDialog: handleSyncDialog,
		};
		const hm = this.hostMeta;
		if (hm.userAgent !== undefined) bridgeOpts.userAgent = hm.userAgent;
		if (hm.language !== undefined) bridgeOpts.language = hm.language;
		if (hm.languages !== undefined) bridgeOpts.languages = hm.languages;
		if (hm.platform !== undefined) bridgeOpts.platform = hm.platform;
		if (hm.hardwareConcurrency !== undefined) {
			bridgeOpts.hardwareConcurrency = hm.hardwareConcurrency;
		}
		if (hm.deviceMemory !== undefined) {
			bridgeOpts.deviceMemory = hm.deviceMemory;
		}
		if (hm.maxTouchPoints !== undefined) {
			bridgeOpts.maxTouchPoints = hm.maxTouchPoints;
		}
		if (hm.devicePixelRatio !== undefined) {
			bridgeOpts.devicePixelRatio = hm.devicePixelRatio;
		}
		if (hm.screen !== undefined) bridgeOpts.screen = hm.screen;
		if (hm.hostMseCodecs !== undefined) {
			bridgeOpts.hostMseCodecs = hm.hostMseCodecs;
		}
		this.domBridge = bindWorkerDomToRealm(this.realm, bridgeOpts);

		this.realm.installGlobals((g) => {
			const realmGeneration = this.loadGeneration;
			Object.defineProperty(g, '__stompDynImport__', {
				value: (referrerUrl: string) => (spec: unknown) =>
					this.loadAndEvaluateModule(
						String(spec),
						referrerUrl ||
							(this.doc?.baseURI && this.doc.baseURI !== 'about:blank'
								? this.doc.baseURI
								: this.url),
						realmGeneration,
						new Set<string>(),
					),
				writable: true,
				configurable: true,
				enumerable: false,
			});
			this.windowObject = this.domBridge?.windowProxy ?? g;
			if (typeof g.dispatchEvent === 'function') {
				const dispatchTarget = this.windowObject ?? g;
				this.windowDispatchEvent = (
					g.dispatchEvent as (event: VirtualEvent) => boolean
				).bind(dispatchTarget);
			}
			this.installMatchMedia(g);
			this.installAdoptedStyleSheetsBridge(g);
			this.installLinkRelListSupportsPatch();
			this.installPostMessageTransferPatch(g);
			this.installSameOriginDocumentAdoptionPatch(g);
			if (typeof g.requestAnimationFrame === 'function') {
				const origRaf = g.requestAnimationFrame as (
					cb: (ts: number) => void,
				) => number;
				const wrappedRaf = (cb: (ts: number) => void): number => {
					if (!this.disposed) {
						this.lastBrowserRafAt = Date.now();
						if (this.onGuestRaf) {
							try {
								this.onGuestRaf(this.tabId);
							} catch {
								// Ignore offload detector callback errors.
							}
						}
					}
					return origRaf.call(g, cb);
				};
				Object.defineProperty(g, 'requestAnimationFrame', {
					value: wrappedRaf,
					writable: true,
					enumerable: false,
					configurable: true,
				});
			}
			this.baselineGlobalKeys = new Set(Object.keys(g));
			if (this.origin === CHROME_WEB_STORE_ORIGIN) {
				this.installWebStoreApi(g);
			}
			if (this.frameBridge) {
				const bridgeName = this.frameBridge;
				const bridgeFn = (payload: unknown): void => {
					if (this.disposed) return;
					this.send(
						WIRE_OP.CUSTOM,
						{
							kind: 'FRAME_MESSAGE',
							type: 'FRAME_MESSAGE',
							tabId: this.tabId,
							data: payload,
						},
						'STOMP_FRAME_MESSAGE',
					);
				};
				Object.defineProperty(g, bridgeName, {
					value: bridgeFn,
					writable: true,
					enumerable: false,
					configurable: true,
				});
			}
		});
		if (this.lastViewportWidth > 0 && this.lastViewportHeight > 0) {
			this.domBridge?.setViewport(
				this.lastViewportWidth,
				this.lastViewportHeight,
				this.lastViewportDpr,
			);
		}
	}

	private callWebStoreApi(
		area: 'webstorePrivate' | 'management',
		call: string,
		args: unknown[],
	): Promise<{ value?: unknown; error?: string; result?: unknown }> {
		if (this.disposed) {
			return Promise.resolve({ error: 'Context disposed' });
		}
		const requestId = this.nextResourceReqId++;
		return new Promise((resolve, reject) => {
			this.pendingWebStoreCalls.set(requestId, { resolve, reject });
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'WEBSTORE_API',
					type: 'WEBSTORE_API',
					tabId: this.tabId,
					requestId,
					area,
					call,
					args,
				},
				'STOMP_WEBSTORE_API',
			);
		});
	}

	private cancelPendingResizeDispatch(): void {
		this.resizeDispatchScheduled = false;
		if (this.pendingResizeRafId !== null) {
			try {
				if (
					this.pendingResizeUsesRaf &&
					typeof cancelAnimationFrame === 'function'
				) {
					cancelAnimationFrame(this.pendingResizeRafId as number);
				} else {
					clearTimeout(
						this.pendingResizeRafId as ReturnType<typeof setTimeout>,
					);
				}
			} catch {
				// Ignore cancel errors.
			}
		}
		this.pendingResizeRafId = null;
		this.pendingResizeUsesRaf = false;
	}

	private scheduleResizeDispatch(): void {
		if (this.resizeDispatchScheduled) return;
		this.resizeDispatchScheduled = true;
		const generation = this.loadGeneration;
		const run = (): void => {
			this.resizeDispatchScheduled = false;
			this.pendingResizeRafId = null;
			if (
				this.disposed ||
				generation !== this.loadGeneration ||
				!this.initialized ||
				!this.doc ||
				this.doc.isDisposed
			) {
				return;
			}
			try {
				this.windowDispatchEvent?.(
					new VirtualEvent('resize', {
						bubbles: false,
						cancelable: false,
					}),
				);
			} catch {
				// Ignore guest resize listener errors.
			}
			const winObj = this.windowObject as {
				visualViewport?: {
					dispatchEvent?: (ev: VirtualEvent) => boolean;
				};
			} | null;
			const vv = winObj?.visualViewport;
			if (vv && typeof vv.dispatchEvent === 'function') {
				try {
					vv.dispatchEvent(
						new VirtualEvent('resize', {
							bubbles: false,
							cancelable: false,
						}),
					);
				} catch {
					// Ignore visualViewport resize listener errors.
				}
			}
			this.notifyMediaQueryLists();
			this.flushMutations();
		};
		if (
			typeof window !== 'undefined' &&
			typeof requestAnimationFrame === 'function'
		) {
			this.pendingResizeUsesRaf = true;
			this.pendingResizeRafId = requestAnimationFrame(run);
		} else {
			this.pendingResizeUsesRaf = false;
			this.pendingResizeRafId = null;
			queueMicrotask(() => {
				if (!this.resizeDispatchScheduled) return;
				run();
			});
		}
	}

	private notifyMediaQueryLists(): void {
		if (this.activeMediaQueryLists.size === 0) return;
		let changed: Array<{
			mql: { dispatchEvent: (ev: VirtualEvent) => unknown };
			media: string;
			matches: boolean;
		}> | null = null;
		for (const entry of this.activeMediaQueryLists) {
			const mql = entry.mqlRef.deref();
			if (!mql) {
				this.activeMediaQueryLists.delete(entry);
				continue;
			}
			const nextMatches = this.evaluateMediaQuery(entry.media);
			if (nextMatches === entry.lastMatches) continue;
			entry.lastMatches = nextMatches;
			if (!changed) changed = [];
			changed.push({ mql, media: entry.media, matches: nextMatches });
		}
		if (!changed) return;
		for (let i = 0; i < changed.length; i++) {
			const item = changed[i];
			const changeEv = new VirtualEvent('change', {
				bubbles: false,
				cancelable: false,
			}) as VirtualEvent & { media: string; matches: boolean };
			changeEv.media = item.media;
			changeEv.matches = item.matches;
			try {
				item.mql.dispatchEvent(changeEv);
			} catch {
				// Ignore guest MediaQueryList listener errors.
			}
		}
	}

	private cachedMediaEnv: MediaQueryEnv | null = null;

	private evaluateMediaQuery(query: string): boolean {
		const width = this.lastViewportWidth > 0 ? this.lastViewportWidth : 1280;
		const height = this.lastViewportHeight > 0 ? this.lastViewportHeight : 720;
		const dpr = this.lastViewportDpr > 0 ? this.lastViewportDpr : 1;
		let env = this.cachedMediaEnv;
		if (
			!env ||
			env.width !== width ||
			env.height !== height ||
			env.colorScheme !== this.hostColorScheme ||
			env.dpr !== dpr ||
			env.reducedMotion !== this.hostReducedMotion ||
			env.forcedColors !== this.hostForcedColors ||
			env.prefersContrast !== this.hostPrefersContrast ||
			env.prefersReducedTransparency !== this.hostPrefersReducedTransparency ||
			env.invertedColors !== this.hostInvertedColors ||
			env.colorGamut !== this.hostColorGamut ||
			env.hover !== this.hostHover ||
			env.anyHover !== this.hostAnyHover ||
			env.pointer !== this.hostPointer ||
			env.anyPointer !== this.hostAnyPointer
		) {
			// Replace with a new object on change so evaluateMediaQuery's WeakMap cache invalidates.
			env = {
				width,
				height,
				colorScheme: this.hostColorScheme,
				mediaType: 'screen',
				dpr,
				reducedMotion: this.hostReducedMotion,
				forcedColors: this.hostForcedColors,
				prefersContrast: this.hostPrefersContrast,
				prefersReducedTransparency: this.hostPrefersReducedTransparency,
				invertedColors: this.hostInvertedColors,
				colorGamut: this.hostColorGamut,
				hover: this.hostHover,
				anyHover: this.hostAnyHover,
				pointer: this.hostPointer,
				anyPointer: this.hostAnyPointer,
			};
			this.cachedMediaEnv = env;
		}
		return evaluateCssMediaQuery(query, env);
	}

	private installMatchMedia(g: Record<string, unknown>): void {
		if (typeof g.MediaQueryListEvent !== 'function') {
			class VirtualMediaQueryListEvent extends VirtualEvent {
				readonly media: string;
				readonly matches: boolean;
				constructor(
					type: string,
					init?: { media?: string; matches?: boolean },
				) {
					super(type, { bubbles: false, cancelable: false });
					this.media = String(init?.media ?? '');
					this.matches = Boolean(init?.matches);
				}
			}
			g.MediaQueryListEvent = VirtualMediaQueryListEvent;
		}
		if (typeof g.MediaQueryList !== 'function') {
			g.MediaQueryList = VirtualMediaQueryList;
		}
		const evaluate = (q: string) => this.evaluateMediaQuery(q);
		const matchMediaFn = markNative(
			(query: string) => {
				const media = String(query ?? '');
				const mql = new VirtualMediaQueryList(media, evaluate);
				for (const existing of this.activeMediaQueryLists) {
					if (!existing.mqlRef.deref()) {
						this.activeMediaQueryLists.delete(existing);
					}
				}
				if (this.activeMediaQueryLists.size < 2048) {
					this.activeMediaQueryLists.add({
						media,
						lastMatches: evaluate(media),
						mqlRef: new WeakRef(mql),
					});
				}
				return mql;
			},
			'matchMedia',
			1,
		);
		this.installedMatchMediaFn = matchMediaFn;
		g.matchMedia = matchMediaFn;
	}

	private extractConstructedSheetCss(sheet: unknown): string {
		if (!sheet || typeof sheet !== 'object') return '';
		const s = sheet as {
			disabled?: boolean;
			_rawCssText?: string | null;
			cssRules?: ArrayLike<{ cssText?: string }>;
		};
		if (s.disabled) return '';
		if (typeof s._rawCssText === 'string') return s._rawCssText;
		const rules = s.cssRules;
		if (!rules || typeof rules.length !== 'number') return '';
		let out = '';
		for (let i = 0; i < rules.length; i++) {
			const text = rules[i]?.cssText;
			if (typeof text === 'string' && text) {
				out = out ? out + '\n' + text : text;
			}
		}
		return out;
	}

	private collectAllAdoptedSheetTargets(): Map<object, Set<number>> {
		const targets = new Map<object, Set<number>>();
		if (!this.doc) return targets;
		const addTarget = (sheet: object, srId: number): void => {
			let set = targets.get(sheet);
			if (!set) {
				set = new Set<number>();
				targets.set(sheet, set);
			}
			set.add(srId);
		};
		const docSheets = this.doc.adoptedStyleSheets;
		if (Array.isArray(docSheets)) {
			for (let i = 0; i < docSheets.length; i++) {
				const item = docSheets[i];
				if (item && typeof item === 'object') addTarget(item, 0);
			}
		}
		for (const sr of this.doc._shadowRoots) {
			const srSheets = sr.adoptedStyleSheets;
			if (!Array.isArray(srSheets) || srSheets.length === 0) continue;
			if (sr.nodeId <= 0) continue;
			this.ensureShadowRootEmitted(sr);
			for (let i = 0; i < srSheets.length; i++) {
				const item = srSheets[i];
				if (item && typeof item === 'object') addTarget(item, sr.nodeId);
			}
		}
		return targets;
	}

	private syncAdoptedSheetForTargets(
		sheet: object,
		activeTargets: ReadonlySet<number>,
	): void {
		if (!this.styleEngine || !this.mutationRing || !this.doc) return;
		const css = this.extractConstructedSheetCss(sheet);
		const hasCss = hasNonWhitespace(css);
		let bindings = this.adoptedSheetBindings.get(sheet);

		// Remove bindings for roots that no longer adopt this sheet (or if empty).
		if (bindings) {
			for (const [srId, entry] of bindings) {
				if (!activeTargets.has(srId) || !hasCss) {
					if (srId === 0) {
						this.styleEngine.removeStylesheet(entry.sheetId);
					}
					this.pushMutation({
						op: MUTATION_OP.SET_SHEET,
						sheetId: entry.sheetId,
						cssText: '',
					});
					bindings.delete(srId);
				}
			}
			if (bindings.size === 0 && !hasCss) {
				this.adoptedSheetBindings.delete(sheet);
				return;
			}
		}
		if (!hasCss) return;

		if (!bindings) {
			bindings = new Map();
			this.adoptedSheetBindings.set(sheet, bindings);
		}
		for (const srId of activeTargets) {
			const existing = bindings.get(srId);
			if (existing && existing.css === css) continue;
			let sheetId: number;
			if (srId > 0) {
				// ShadowRoot adopted sheets stay scoped to the shadow tree and must not
				// pollute the global light-DOM styleEngine. Reuse existing sheetId to
				// preserve <style> order in place.
				sheetId = existing ? existing.sheetId : this.nextShadowSheetId++;
			} else {
				if (existing) {
					this.styleEngine.removeStylesheet(existing.sheetId);
					this.pushMutation({
						op: MUTATION_OP.SET_SHEET,
						sheetId: existing.sheetId,
						cssText: '',
					});
				}
				sheetId = this.styleEngine.addStylesheet(css, {
					baseUrl: this.url,
					namespaceCustomProps: true,
					scopeViewportUnits: true,
				}).sheetId;
			}
			bindings.set(srId, { sheetId, css });
			const emittedCss = srId > 0 ? `/*@vdom-sr:${srId}*/\n${css}` : css;
			this.pushMutation({
				op: MUTATION_OP.SET_SHEET,
				sheetId,
				cssText: emittedCss,
			});
		}
	}

	private scheduleAdoptedSheetSync(sheet: object): void {
		if (!this.styleEngine || !this.mutationRing || !this.doc) return;
		this.pendingAdoptedSheetSyncs.add(sheet);
		this.scheduleMutationFlush();
	}

	private scheduleAdoptedStyleSheetsSync(): void {
		if (!this.styleEngine || !this.mutationRing || !this.doc) return;
		this.adoptedStyleSheetsDirty = true;
		this.scheduleMutationFlush();
	}

	private drainPendingAdoptedSheetSyncs(): void {
		if (this.adoptedStyleSheetsDirty) {
			this.adoptedStyleSheetsDirty = false;
			this.pendingAdoptedSheetSyncs.clear();
			this.syncAdoptedStyleSheets();
			return;
		}
		if (this.pendingAdoptedSheetSyncs.size === 0) return;
		if (!this.styleEngine || !this.mutationRing || !this.doc) {
			this.pendingAdoptedSheetSyncs.clear();
			return;
		}
		if (this.pendingAdoptedSheetSyncs.size === 1) {
			const sheet = this.pendingAdoptedSheetSyncs.values().next().value;
			this.pendingAdoptedSheetSyncs.clear();
			if (!sheet) return;
			const targets = this.collectAllAdoptedSheetTargets();
			const activeTargets = targets.get(sheet);
			if (!activeTargets || activeTargets.size === 0) return;
			this.syncAdoptedSheetForTargets(sheet, activeTargets);
			return;
		}
		const sheets = Array.from(this.pendingAdoptedSheetSyncs);
		this.pendingAdoptedSheetSyncs.clear();
		const targets = this.collectAllAdoptedSheetTargets();
		for (const sheet of sheets) {
			const activeTargets = targets.get(sheet);
			if (!activeTargets || activeTargets.size === 0) continue;
			this.syncAdoptedSheetForTargets(sheet, activeTargets);
		}
	}

	private syncSingleAdoptedSheet(sheet: object): void {
		this.pendingAdoptedSheetSyncs.delete(sheet);
		if (!this.styleEngine || !this.mutationRing || !this.doc) return;
		const targets = this.collectAllAdoptedSheetTargets();
		const activeTargets = targets.get(sheet);
		if (!activeTargets || activeTargets.size === 0) return;
		this.syncAdoptedSheetForTargets(sheet, activeTargets);
	}

	private syncAdoptedStyleSheets(flushNow = false): void {
		if (!this.styleEngine || !this.mutationRing || !this.doc) return;
		const targets = this.collectAllAdoptedSheetTargets();
		for (const [sheet, bindings] of this.adoptedSheetBindings) {
			const activeTargets = targets.get(sheet);
			if (!activeTargets || activeTargets.size === 0) {
				for (const [srId, entry] of bindings.entries()) {
					if (srId === 0) {
						this.styleEngine.removeStylesheet(entry.sheetId);
					}
					this.pushMutation({
						op: MUTATION_OP.SET_SHEET,
						sheetId: entry.sheetId,
						cssText: '',
					});
				}
				this.adoptedSheetBindings.delete(sheet);
			}
		}
		for (const [sheet, activeTargets] of targets.entries()) {
			this.syncAdoptedSheetForTargets(sheet, activeTargets);
		}
		if (flushNow) {
			this.flushMutations();
		}
	}

	private installAdoptedStyleSheetsBridge(g: Record<string, unknown>): void {
		const doc = this.doc;
		if (!doc) return;
		const notifyAdopted = () => this.scheduleAdoptedStyleSheetsSync();
		let adoptedList: unknown[] = createObservableAdoptedStyleSheets(
			Array.isArray(doc.adoptedStyleSheets) ? doc.adoptedStyleSheets : [],
			notifyAdopted,
		);
		Object.defineProperty(doc, 'adoptedStyleSheets', {
			configurable: true,
			enumerable: true,
			get: () => adoptedList,
			set: (value: unknown) => {
				adoptedList = createObservableAdoptedStyleSheets(
					toSheetArray(value),
					notifyAdopted,
				);
				this.scheduleAdoptedStyleSheetsSync();
			},
		});
		doc.setShadowAdoptedStyleSheetsHook(() => {
			this.scheduleAdoptedStyleSheetsSync();
		});

		const BaseCtor = g.CSSStyleSheet as
			(new (...args: unknown[]) => Record<string, unknown>) | undefined;
		if (typeof BaseCtor !== 'function') return;
		const proto = BaseCtor.prototype as Record<string, unknown> | undefined;
		if (!proto || typeof proto !== 'object') return;
		const alreadyHooked = cssStyleSheetProtoCallbacks.has(proto);
		cssStyleSheetProtoCallbacks.set(proto, (sheet, batch) => {
			if (batch) {
				this.scheduleAdoptedSheetSync(sheet);
			} else {
				this.syncSingleAdoptedSheet(sheet);
			}
		});
		if (alreadyHooked) return;

		// Hook CSSStyleSheet.prototype once per realm instead of wrapping every
		// constructed instance in a Proxy.
		for (const methodName of [
			'replaceSync',
			'insertRule',
			'deleteRule',
			'addRule',
			'removeRule',
		]) {
			const orig = proto[methodName];
			if (typeof orig !== 'function') continue;
			const batch = methodName !== 'replaceSync';
			const origFn = orig as (...a: unknown[]) => unknown;
			const wrapped = markNative(
				function (this: unknown, ...mArgs: unknown[]): unknown {
					const res = origFn.apply(this, mArgs);
					if (this && typeof this === 'object') {
						cssStyleSheetProtoCallbacks.get(proto)?.(this, batch);
					}
					return res;
				},
				methodName,
				origFn.length,
			);
			try {
				Object.defineProperty(proto, methodName, {
					configurable: true,
					writable: true,
					value: wrapped,
				});
			} catch {
				// Ignore non-configurable prototype properties.
			}
		}
		const origReplace = proto.replace;
		if (typeof origReplace === 'function') {
			const origReplaceFn = origReplace as (...a: unknown[]) => unknown;
			const wrappedReplace = markNative(
				function (this: unknown, ...mArgs: unknown[]): unknown {
					const res = origReplaceFn.apply(this, mArgs);
					if (res && typeof (res as Promise<unknown>).then === 'function') {
						return (res as Promise<unknown>).then((v) => {
							if (this && typeof this === 'object') {
								cssStyleSheetProtoCallbacks.get(proto)?.(this, false);
							}
							return v;
						});
					}
					if (this && typeof this === 'object') {
						cssStyleSheetProtoCallbacks.get(proto)?.(this, false);
					}
					return res;
				},
				'replace',
				origReplaceFn.length,
			);
			try {
				Object.defineProperty(proto, 'replace', {
					configurable: true,
					writable: true,
					value: wrappedReplace,
				});
			} catch {
				// Ignore non-configurable prototype properties.
			}
		}
	}

	private installLinkRelListSupportsPatch(): void {
		// Handled natively in VirtualAttributeTokenList.supports() for rel attributes.
	}

	/**
	 * Preserves transferred MessagePorts on same-window `window.postMessage(data,
	 * targetOriginOrOptions, transfer)` calls. `WorkerDomBridge`'s default
	 * `postMessage` drops the 3rd `transfer` argument (and `options.transfer`),
	 * leaving `event.ports[0]` undefined for scripts that transfer a MessagePort
	 * (e.g. Google Sodar / ad frames on BBC News and ESPN).
	 */
	private installPostMessageTransferPatch(g: Record<string, unknown>): void {
		const origPostMessage = g.postMessage;
		if (typeof origPostMessage !== 'function') return;
		const dispatchWithTransfer = (
			data: unknown,
			targetOriginOrOptions:
				string | { targetOrigin?: string; transfer?: readonly unknown[] },
			transfer?: readonly unknown[],
		): void => {
			const parsed = parsePostMessageArgs(targetOriginOrOptions, transfer);
			const rawTransfer = parsed.transfer;
			let ports: WidgetPortLike[] | null = null;
			for (let i = 0; i < rawTransfer.length; i++) {
				const item = rawTransfer[i];
				if (isWidgetPortLike(item)) {
					if (ports === null) ports = [item];
					else ports.push(item);
				}
			}
			const transferPorts = ports ?? EMPTY_WIDGET_PORTS;
			const cloned = safeCloneWidgetPayload(data);
			const resolvedTargetOrigin = parsed.targetOrigin || '*';
			if (!this.isChildFrame && !this.disposed) {
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: 'FRAME_MESSAGE',
						type: 'FRAME_MESSAGE',
						tabId: this.tabId,
						data: cloned,
						targetOrigin: resolvedTargetOrigin,
					},
					'STOMP_FRAME_MESSAGE',
				);
			}
			const sent = this.postToPeer('host', cloned, resolvedTargetOrigin);
			if (
				!sent &&
				this.domBridge &&
				matchesTargetOrigin(resolvedTargetOrigin, this.origin, this.origin)
			) {
				this.domBridge.dispatchMessage(
					cloned,
					this.origin,
					this.windowObject ?? g,
					transferPorts,
				);
			}
		};
		const patchedPostMessage = markNative(
			function postMessage(
				this: unknown,
				data: unknown,
				targetOriginOrOptions:
					| string
					| { targetOrigin?: string; transfer?: readonly unknown[] } = '*',
				transfer?: readonly unknown[],
			): void {
				const hasTransfer =
					(Array.isArray(transfer) && transfer.length > 0) ||
					(targetOriginOrOptions !== null &&
						typeof targetOriginOrOptions === 'object' &&
						Array.isArray(targetOriginOrOptions.transfer) &&
						targetOriginOrOptions.transfer.length > 0);
				if (!hasTransfer) {
					(
						origPostMessage as (
							d: unknown,
							t?:
								| string
								| { targetOrigin?: string; transfer?: readonly unknown[] },
						) => void
					).call(this, data, targetOriginOrOptions);
					return;
				}
				dispatchWithTransfer(data, targetOriginOrOptions, transfer);
			},
			'postMessage',
			2,
		);
		Object.defineProperty(g, 'postMessage', {
			value: patchedPostMessage,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}

	/**
	 * Links same-origin `VirtualDocument` instances created for `<iframe>`
	 * `contentDocument` / `contentWindow.document` and `window.open()` popups to
	 * `this.doc` via `_inertParentDoc`, so DOM insertion (`appendChild` /
	 * `insertBefore`) adopts same-origin nodes per DOM Standard §4.2.4 instead of
	 * throwing `Cross-document node access denied`.
	 */
	private installSameOriginDocumentAdoptionPatch(
		g: Record<string, unknown>,
	): void {
		const linkSameOriginDoc = (candidate: unknown): void => {
			if (
				!(candidate instanceof VirtualDocument) ||
				!this.doc ||
				candidate === this.doc ||
				candidate._inertParentDoc
			) {
				return;
			}
			let cursor: VirtualDocument | null = this.doc;
			while (cursor) {
				if (cursor === candidate) return;
				cursor = cursor._inertParentDoc;
			}
			candidate._inertParentDoc = this.doc;
		};

		const iframeCtor = g.HTMLIFrameElement as
			{ prototype?: Record<string, unknown> } | undefined;
		const iframeProto = iframeCtor?.prototype;
		if (iframeProto && typeof iframeProto === 'object') {
			const contentDocDesc = Object.getOwnPropertyDescriptor(
				iframeProto,
				'contentDocument',
			);
			if (contentDocDesc?.get && contentDocDesc.configurable !== false) {
				const origGet = contentDocDesc.get;
				Object.defineProperty(iframeProto, 'contentDocument', {
					configurable: true,
					enumerable: contentDocDesc.enumerable ?? true,
					get: markNative(
						function contentDocument(this: unknown): unknown {
							const doc = origGet.call(this);
							linkSameOriginDoc(doc);
							return doc;
						},
						'get contentDocument',
						0,
					),
				});
			}

			const contentWinDesc = Object.getOwnPropertyDescriptor(
				iframeProto,
				'contentWindow',
			);
			if (contentWinDesc?.get && contentWinDesc.configurable !== false) {
				const origGet = contentWinDesc.get;
				Object.defineProperty(iframeProto, 'contentWindow', {
					configurable: true,
					enumerable: contentWinDesc.enumerable ?? true,
					get: markNative(
						function contentWindow(this: unknown): unknown {
							const win = origGet.call(this);
							if (win && typeof win === 'object') {
								try {
									linkSameOriginDoc((win as { document?: unknown }).document);
								} catch {
									// Cross-origin contentWindow.document throws SecurityError; preserve isolation.
								}
							}
							return win;
						},
						'get contentWindow',
						0,
					),
				});
			}
		}

		const origOpen = g.open;
		if (typeof origOpen === 'function') {
			const wrappedOpen = markNative(
				function open(this: unknown, ...args: unknown[]): unknown {
					const win = (origOpen as (...a: unknown[]) => unknown).apply(
						this,
						args,
					);
					if (win && typeof win === 'object') {
						try {
							linkSameOriginDoc((win as { document?: unknown }).document);
						} catch {
							// Cross-origin popup document throws SecurityError; preserve isolation.
						}
					}
					return win;
				},
				'open',
				3,
			);
			Object.defineProperty(g, 'open', {
				value: wrappedOpen,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
	}

	private installWebStoreApi(g: Record<string, unknown>): void {
		const runtimeObj: Record<string, unknown> =
			g.chrome &&
			typeof g.chrome === 'object' &&
			(g.chrome as Record<string, unknown>).runtime &&
			typeof (g.chrome as Record<string, unknown>).runtime === 'object'
				? ((g.chrome as Record<string, unknown>).runtime as Record<
						string,
						unknown
					>)
				: {};
		const chromeObj: Record<string, unknown> =
			g.chrome && typeof g.chrome === 'object'
				? (g.chrome as Record<string, unknown>)
				: {};
		chromeObj.runtime = runtimeObj;

		const makeMethod = (
			area: 'webstorePrivate' | 'management',
			call: string,
		) => {
			return (...rawArgs: unknown[]): Promise<unknown> | undefined => {
				let cb: ((...cbArgs: unknown[]) => void) | null = null;
				const args = rawArgs.slice();
				if (args.length > 0 && typeof args[args.length - 1] === 'function') {
					cb = args.pop() as (...cbArgs: unknown[]) => void;
				}
				const promise = this.callWebStoreApi(area, call, args).then((ans) => {
					if (ans.error) {
						runtimeObj.lastError = { message: ans.error };
						if (cb) {
							try {
								if (ans.result !== undefined) {
									cb(ans.result);
								} else {
									cb();
								}
							} finally {
								delete runtimeObj.lastError;
							}
							return undefined;
						}
						delete runtimeObj.lastError;
						throw new Error(ans.error);
					}
					delete runtimeObj.lastError;
					if (cb) {
						cb(ans.value);
						return undefined;
					}
					return ans.value;
				});
				return cb ? undefined : promise;
			};
		};

		const makeEvent = (name: string) => {
			let set = this.webStoreEventListeners.get(name);
			if (!set) {
				set = new Set();
				this.webStoreEventListeners.set(name, set);
			}
			const listeners = set;
			return {
				addListener(fn: (arg: unknown) => void): void {
					if (typeof fn === 'function') listeners.add(fn);
				},
				removeListener(fn: (arg: unknown) => void): void {
					listeners.delete(fn);
				},
				hasListener(fn: (arg: unknown) => void): boolean {
					return listeners.has(fn);
				},
				hasListeners(): boolean {
					return listeners.size > 0;
				},
			};
		};

		const webstorePrivate: Record<string, unknown> = {
			ExtensionInstallStatus: {
				BLACKLISTED: 'blacklisted',
				BLOCKED_BY_POLICY: 'blocked_by_policy',
				CAN_REQUEST: 'can_request',
				CORRUPTED: 'corrupted',
				CUSTODIAN_APPROVAL_REQUIRED: 'custodian_approval_required',
				CUSTODIAN_APPROVAL_REQUIRED_FOR_INSTALLATION:
					'custodian_approval_required_for_installation',
				DEPRECATED_MANIFEST_VERSION: 'deprecated_manifest_version',
				DISABLED: 'disabled',
				ENABLED: 'enabled',
				FORCE_INSTALLED: 'force_installed',
				INSTALLABLE: 'installable',
				REQUEST_PENDING: 'request_pending',
				TERMINATED: 'terminated',
			},
			MV2DeprecationStatus: {
				HARD_DISABLE: 'hard_disable',
				INACTIVE: 'inactive',
				SOFT_DISABLE: 'soft_disable',
				WARNING: 'warning',
			},
			PromotionType: {
				CHROME_ENTERPRISE_CORE: 'CHROME_ENTERPRISE_CORE',
				CHROME_ENTERPRISE_PREMIUM: 'CHROME_ENTERPRISE_PREMIUM',
				PROMOTION_TYPE_UNSPECIFIED: 'PROMOTION_TYPE_UNSPECIFIED',
			},
			Result: {
				ALREADY_INSTALLED: 'already_installed',
				BLACKLISTED: 'blacklisted',
				BLOCKED_BY_POLICY: 'blocked_by_policy',
				BLOCKED_FOR_CHILD_ACCOUNT: 'blocked_for_child_account',
				EMPTY_STRING: '',
				FEATURE_DISABLED: 'feature_disabled',
				ICON_ERROR: 'icon_error',
				INSTALL_ERROR: 'install_error',
				INSTALL_IN_PROGRESS: 'install_in_progress',
				INVALID_ICON_URL: 'invalid_icon_url',
				INVALID_ID: 'invalid_id',
				LAUNCH_IN_PROGRESS: 'launch_in_progress',
				MANIFEST_ERROR: 'manifest_error',
				MISSING_DEPENDENCIES: 'missing_dependencies',
				SUCCESS: 'success',
				UNKNOWN_ERROR: 'unknown_error',
				UNSUPPORTED_EXTENSION_TYPE: 'unsupported_extension_type',
				USER_CANCELLED: 'user_cancelled',
				USER_GESTURE_REQUIRED: 'user_gesture_required',
			},
			WebGlStatus: {
				WEBGL_ALLOWED: 'webgl_allowed',
				WEBGL_BLOCKED: 'webgl_blocked',
			},
		};
		for (const call of [
			'beginInstallWithManifest3',
			'completeInstall',
			'enableAppLauncher',
			'getBrowserLogin',
			'getExtensionStatus',
			'getFullChromeVersion',
			'getIsLauncherEnabled',
			'getMV2DeprecationStatus',
			'getReferrerChain',
			'getStoreLogin',
			'getWebGLStatus',
			'install',
			'isInIncognitoMode',
			'isPendingCustodianApproval',
			'logEnterprisePromoShown',
			'onEnterprisePromoClick',
			'setStoreLogin',
			'shouldShowEnterprisePromotionBanner',
		]) {
			webstorePrivate[call] = makeMethod('webstorePrivate', call);
		}

		const management: Record<string, unknown> = {
			ExtensionDisabledReason: {
				PERMISSIONS_INCREASE: 'permissions_increase',
				UNKNOWN: 'unknown',
			},
			ExtensionInstallType: {
				ADMIN: 'admin',
				DEVELOPMENT: 'development',
				NORMAL: 'normal',
				OTHER: 'other',
				SIDELOAD: 'sideload',
			},
			ExtensionType: {
				EXTENSION: 'extension',
				HOSTED_APP: 'hosted_app',
				LEGACY_PACKAGED_APP: 'legacy_packaged_app',
				LOGIN_SCREEN_EXTENSION: 'login_screen_extension',
				PACKAGED_APP: 'packaged_app',
				THEME: 'theme',
			},
			LaunchType: {
				OPEN_AS_FULL_SCREEN: 'OPEN_FULL_SCREEN',
				OPEN_AS_PINNED_TAB: 'OPEN_AS_PINNED_TAB',
				OPEN_AS_REGULAR_TAB: 'OPEN_AS_REGULAR_TAB',
				OPEN_AS_WINDOW: 'OPEN_AS_WINDOW',
			},
			onInstalled: makeEvent('onInstalled'),
			onUninstalled: makeEvent('onUninstalled'),
			onEnabled: makeEvent('onEnabled'),
			onDisabled: makeEvent('onDisabled'),
		};
		for (const call of [
			'createAppShortcut',
			'generateAppForLink',
			'get',
			'getAll',
			'getPermissionWarningsById',
			'launchApp',
			'setEnabled',
			'setLaunchType',
			'uninstall',
		]) {
			management[call] = makeMethod('management', call);
		}

		chromeObj.webstorePrivate = webstorePrivate;
		chromeObj.management = management;
		g.chrome = chromeObj;
	}

	private handleInit(msg: VdomWorkerInitMessage): void {
		if (this.initialized) {
			this.teardownSession();
		}

		this.tabId = msg.tabId;
		this.instanceId = msg.instanceId ?? msg.tabId;
		this.url = msg.url ?? 'about:blank';
		this.origin = deriveOrigin(this.url, msg.origin);
		this.initialCookies =
			typeof msg.initialCookies === 'string' ? msg.initialCookies : '';
		this.lastEmittedTitle = '';
		this.lastEmittedIcon = null;
		this.lastEmittedDescription = null;
		if (typeof msg.hasOpener === 'boolean') {
			this.hasOpener = msg.hasOpener;
		}
		this.isChildFrame = Boolean(msg.isChildFrame);
		this.parentOrigin =
			typeof msg.parentOrigin === 'string' ? msg.parentOrigin : '';
		this.childFrameNodeId =
			typeof msg.childFrameNodeId === 'number' &&
			Number.isFinite(msg.childFrameNodeId)
				? msg.childFrameNodeId
				: 0;
		this.frameBridge =
			typeof msg.frameBridge === 'string' ? msg.frameBridge : '';
		this.windowName = typeof msg.windowName === 'string' ? msg.windowName : '';
		this.referrer = typeof msg.referrer === 'string' ? msg.referrer : '';
		this.ancestorOrigins = Array.isArray(msg.ancestorOrigins)
			? toStringArray(msg.ancestorOrigins)
			: [];
		this.siblingFrames = Array.isArray(msg.siblingFrames)
			? msg.siblingFrames.map((s) => ({
					nodeId: Number(s.nodeId) || 0,
					name: typeof s.name === 'string' ? s.name : '',
					origin: typeof s.origin === 'string' ? s.origin : '',
				}))
			: [];
		this.widgetRelay?.dispose();
		this.widgetRelay = new WidgetPostMessageRelay({
			ownerId: this.tabId,
			sendEnvelope: (envelope) => {
				if (this.disposed) return;
				this.send(
					WIRE_OP.CUSTOM,
					{ ...envelope, tabId: this.tabId },
					'STOMP_WIDGET_BRIDGE',
				);
			},
		});
		this.hostColorScheme =
			msg.colorScheme === 'dark' || msg.colorScheme === 'light'
				? msg.colorScheme
				: 'light';
		this.hostReducedMotion =
			msg.reducedMotion === 'reduce' || msg.reducedMotion === 'no-preference'
				? msg.reducedMotion
				: 'no-preference';
		this.hostForcedColors =
			msg.forcedColors === 'active' || msg.forcedColors === 'none'
				? msg.forcedColors
				: 'none';
		this.hostPrefersContrast =
			msg.prefersContrast === 'no-preference' ||
			msg.prefersContrast === 'more' ||
			msg.prefersContrast === 'less' ||
			msg.prefersContrast === 'custom'
				? msg.prefersContrast
				: 'no-preference';
		this.hostPrefersReducedTransparency =
			msg.prefersReducedTransparency === 'reduce' ||
			msg.prefersReducedTransparency === 'no-preference'
				? msg.prefersReducedTransparency
				: 'no-preference';
		this.hostInvertedColors =
			msg.invertedColors === 'inverted' || msg.invertedColors === 'none'
				? msg.invertedColors
				: 'none';
		this.hostColorGamut =
			msg.colorGamut === 'srgb' ||
			msg.colorGamut === 'p3' ||
			msg.colorGamut === 'rec2020'
				? msg.colorGamut
				: 'srgb';
		this.hostHover =
			msg.hover === 'hover' || msg.hover === 'none' ? msg.hover : 'hover';
		this.hostAnyHover =
			msg.anyHover === 'hover' || msg.anyHover === 'none'
				? msg.anyHover
				: 'hover';
		this.hostPointer =
			msg.pointer === 'fine' ||
			msg.pointer === 'coarse' ||
			msg.pointer === 'none'
				? msg.pointer
				: 'fine';
		this.hostAnyPointer =
			msg.anyPointer === 'fine' ||
			msg.anyPointer === 'coarse' ||
			msg.anyPointer === 'none'
				? msg.anyPointer
				: 'fine';
		const hostMeta: typeof this.hostMeta = {};
		if (msg.userAgent !== undefined) hostMeta.userAgent = msg.userAgent;
		if (msg.language !== undefined) hostMeta.language = msg.language;
		if (msg.languages !== undefined) hostMeta.languages = msg.languages;
		if (msg.platform !== undefined) hostMeta.platform = msg.platform;
		if (msg.hardwareConcurrency !== undefined)
			hostMeta.hardwareConcurrency = msg.hardwareConcurrency;
		if (msg.deviceMemory !== undefined)
			hostMeta.deviceMemory = msg.deviceMemory;
		if (msg.maxTouchPoints !== undefined)
			hostMeta.maxTouchPoints = msg.maxTouchPoints;
		if (msg.devicePixelRatio !== undefined)
			hostMeta.devicePixelRatio = msg.devicePixelRatio;
		if (msg.screen !== undefined) hostMeta.screen = msg.screen;
		if (
			msg.hostMseCodecs !== undefined &&
			typeof msg.hostMseCodecs === 'object' &&
			msg.hostMseCodecs !== null
		)
			hostMeta.hostMseCodecs = msg.hostMseCodecs;
		this.hostMeta = hostMeta;
		if (isSharedArrayBuffer(msg.dialogBuffer)) {
			this.dialogBuffer = msg.dialogBuffer;
		}
		if (isSharedArrayBuffer(msg.syncLayoutBuffer)) {
			this.syncLayoutBuffer = msg.syncLayoutBuffer;
		}

		this.mutationRing = msg.sharedBuffer
			? new MutationRing({ sharedBuffer: msg.sharedBuffer })
			: new MutationRing({ useSharedArrayBuffer: false });

		this.doc = new VirtualDocument({ url: this.url });
		this.styleEngine = new ScopedStyleEngine(this.instanceId, {
			colorScheme: this.hostColorScheme,
			dpr: this.lastViewportDpr,
			reducedMotion: this.hostReducedMotion,
			forcedColors: this.hostForcedColors,
			prefersContrast: this.hostPrefersContrast,
			prefersReducedTransparency: this.hostPrefersReducedTransparency,
			invertedColors: this.hostInvertedColors,
			colorGamut: this.hostColorGamut,
			hover: this.hostHover,
			anyHover: this.hostAnyHover,
			pointer: this.hostPointer,
			anyPointer: this.hostAnyPointer,
		});
		this.geometryCache = new LayoutGeometryCache({
			useSharedArrayBuffer: false,
		});
		if (msg.initialLocalStorage) {
			this.applySeedLocalStorage(this.origin, msg.initialLocalStorage);
		}
		const allowSloppyScripts = true;
		const initOrigin = this.origin;
		this.realm = new StompRealm({
			id: this.instanceId,
			origin: initOrigin,
			url: this.url,
			allowSloppyScripts,
			evalTimeoutMs: this.evalTimeoutMs,
			debugHook: (event) => this.recordRealmDebugEvent(event),
			consoleHook: (level, args) => {
				if (level === 'error' || level === 'warn') {
					const fn =
						level === 'error'
							? globalThis.console?.error
							: globalThis.console?.warn;
					if (typeof fn === 'function') {
						const parts: string[] = [];
						for (let i = 0; i < args.length && i < 8; i++) {
							const a = args[i];
							let s: string;
							try {
								if (typeof a === 'string') {
									s = a;
								} else if (a && typeof a === 'object') {
									const err = a as { stack?: unknown; message?: unknown };
									if (typeof err.stack === 'string' && err.stack) {
										s = err.stack;
									} else if (typeof err.message === 'string' && err.message) {
										s = err.message;
									} else {
										s = String(a);
									}
								} else {
									s = String(a);
								}
							} catch {
								s = '<unformattable>';
							}
							if (s.length > 512) s = s.slice(0, 512);
							parts.push(s);
						}
						let joined: string;
						if (parts.length === 0) {
							joined = '';
						} else if (parts.length === 1) {
							joined = parts[0];
						} else {
							joined = parts[0];
							for (let i = 1; i < parts.length; i++) {
								joined += ` ${parts[i]}`;
							}
						}
						joined = joined.trim() || '<empty>';
						fn.call(
							globalThis.console,
							`[guest:${level}] ${joined.slice(0, 1500)}`,
						);
					}
				}
			},
			onLocalStorageChange: (key, _oldVal, newVal) =>
				this.handleGuestLocalStorageChange(initOrigin, key, newVal),
		});
		this.seedRealmLocalStorage(this.realm, initOrigin);
		if (this.ssrSuspendMode) {
			installHeapSuspendRuntime(
				this.realm.globalThis as Record<string, unknown>,
				(code) => this.realm?.evaluate(`${code}\n;undefined;`),
			);
		}
		this.bindRealmDomBridge();

		this.doc.setMutationSink((ev) => this.onDocumentMutation(ev));
		this.doc._onInsertBatchDone = () => this.drainDeferredBatchScripts();
		this.wireDocumentHostHooks(this.doc);
		this.doc._onFocusChange = (nodeId, focused) => {
			if (this.disposed) return;
			this.flushMutations();
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'FOCUS_CMD',
					type: 'FOCUS_CMD',
					tabId: this.tabId,
					nodeId,
					focused,
				},
				'STOMP_FOCUS_CMD',
			);
		};
		this.doc._onValueChange = (nodeId, value) => {
			if (this.disposed) return;
			this.flushMutations();
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'VALUE_SYNC',
					type: 'VALUE_SYNC',
					tabId: this.tabId,
					nodeId,
					value,
				},
				'STOMP_VALUE_SYNC',
			);
		};
		this.initialized = true;

		this.send(
			WIRE_OP.READY,
			{
				tabId: this.tabId,
				instanceId: this.instanceId,
				origin: this.origin,
				mode: this.mutationRing.mode,
			},
			'STOMP_READY',
		);

		if (typeof msg.html === 'string') {
			this.loadHtmlInternal(msg.html);
		}
		if (this.pendingLoadHtml) {
			const queued = this.pendingLoadHtml;
			this.pendingLoadHtml = null;
			this.handleLoadHtml(queued);
		}
	}

	private handleLoadHtml(msg: VdomWorkerLoadHtmlMessage): void {
		if (!this.initialized || !this.doc || !this.styleEngine) {
			this.pendingLoadHtml = msg;
			return;
		}
		this.loadGeneration += 1;
		this.pendingBlockingSheetsPromise = null;
		// Start Cache API lowerer hydration immediately so it overlaps with HTML
		// parsing, CSS scoping, and subresource fetches.
		void hydratePersistentLowerCache();
		this.lastEmittedTitle = '';
		this.lastEmittedIcon = null;
		this.lastEmittedDescription = null;
		this.lastEmittedThemeColor = null;
		this.lastEmittedPageColorScheme = null;
		this.ssrDomContentLoadedFired = false;
		this.ssrLoadFired = false;
		this.installedMatchMediaFn = null;
		if (msg.url) {
			this.url = msg.url;
			if (
				this.isChildFrame &&
				this.parentOrigin &&
				this.parentOrigin !== 'null' &&
				isAboutBlankOrSrcdoc(msg.url)
			) {
				this.origin = this.parentOrigin;
			} else {
				this.origin = deriveOrigin(msg.url);
			}
		}
		if (typeof msg.initialCookies === 'string') {
			this.initialCookies = msg.initialCookies;
		}
		this.iframeNodes.clear();
		this.pendingIFramePostMessages.clear();
		this.emittedShadowRoots.clear();
		this.styleSheetIds.clear();
		this.adoptedSheetBindings.clear();
		this.hostExtendedLayout.clear();
		this.pendingAdoptedSheetSyncs.clear();
		this.adoptedStyleSheetsDirty = false;
		this.loadedLinkUrls.clear();
		this.loadedLinkKeys.clear();
		this.executedScripts = new WeakSet<VirtualElement>();
		this.dynamicScripts = new WeakSet<VirtualElement>();
		this.dynamicLinks = new WeakSet<VirtualElement>();
		this.deferredBatchScripts = [];
		this.rawInitialHtml = '';
		this.executedScriptKeys.clear();
		this.skipScriptKeys.clear();
		this.ssrMutationCount = 0;
		this.ssrBudgetExceeded = false;
		this.lastResumeResult = null;
		this.pendingSsrState = msg.ssrState ?? null;
		for (const key of getSkipScriptKeysFromState(msg.ssrState)) {
			this.skipScriptKeys.add(key);
		}
		this.orderedDynamicScripts.length = 0;
		this.orderedDynamicScriptsHead = 0;
		this.preloadedBlockingScripts = new WeakMap<
			VirtualElement,
			PreloadedBlockingScript
		>();
		this.pendingAsyncScriptLaunchers.clear();
		this.preloadedResources.clear();
		this.preloadedResourceBytes = 0;
		this.activePreloadCount = 0;
		this.highPriorityPreloadQueue.length = 0;
		this.highPriorityPreloadHead = 0;
		this.normalPriorityPreloadQueue.length = 0;
		this.normalPriorityPreloadHead = 0;
		this.preloadQueue.length = 0;
		this.preloadQueueHead = 0;
		if (this.activeRenderGateTimer !== null) {
			clearTimeout(this.activeRenderGateTimer);
			this.activeRenderGateTimer = null;
		}
		// Dispose the previous DOM bridge BEFORE rejecting in-flight fetches or
		// tearing down the realm so dead-realm promise/microtask continuations
		// are suppressed instead of running against a wiped realm global object.
		if (this.domBridge) {
			try {
				this.domBridge.dispose();
			} catch {
				// Ignore domBridge teardown errors during navigation reset.
			}
			this.domBridge = null;
		}
		for (const pending of this.pendingWebStoreCalls.values()) {
			pending.reject(new Error('VdomWorkerRuntime navigated'));
		}
		this.pendingWebStoreCalls.clear();
		this.webStoreEventListeners.clear();
		this.importMap = { imports: {}, scopes: {} };
		this.moduleCache.clear();
		this.modulePending.clear();
		for (const pending of this.pendingResourceFetches.values()) {
			pending.reject(new Error('VdomWorkerRuntime navigated'));
		}
		this.pendingResourceFetches.clear();
		for (const pending of this.pendingBinaryResourceFetches.values()) {
			pending.reject(new Error('VdomWorkerRuntime navigated'));
		}
		this.pendingBinaryResourceFetches.clear();
		for (const entry of this.pendingStreamFetches.values()) {
			if (!entry.closed && entry.controller) {
				entry.closed = true;
				try {
					entry.controller.error(new Error('VdomWorkerRuntime navigated'));
				} catch {
					// Already closed.
				}
			}
		}
		this.pendingStreamFetches.clear();
		this.currentScriptStack.length = 0;
		this.geometryCache = new LayoutGeometryCache({
			useSharedArrayBuffer: false,
		});
		this.styleEngine.clear();
		this.activeMediaQueryLists.clear();
		if (this.rafIdleTimer !== null) {
			clearInterval(this.rafIdleTimer);
			this.rafIdleTimer = null;
		}
		this.offloadedFromRemote = false;
		this.returnToRemoteEmitted = false;
		this.cancelPendingResizeDispatch();
		this.pendingMutationCount = 0;
		this.deferredMutationCmd = null;
		this.cancelScheduledFlush();
		this.pendingAdoptedSheetSyncs.clear();
		this.pendingAdSlots.length = 0;
		this.mutationRing?.flushTransferable();
		this.transferredCanvases.clear();
		this.canvasTransferListeners.clear();
		this.mediaEventListeners.clear();
		this.wsEventListeners.clear();
		if (this.realm) {
			try {
				this.realm.dispose();
			} catch {
				// Ignore realm teardown errors during document reset.
			}
		}
		this.doc.setMutationSink(null);
		try {
			this.doc.dispose();
		} catch {
			// Ignore document teardown errors during document reset.
		}
		this.doc = new VirtualDocument({ url: this.url });
		this.doc.setMutationSink((ev) => this.onDocumentMutation(ev));
		this.doc._onInsertBatchDone = () => this.drainDeferredBatchScripts();
		this.wireDocumentHostHooks(this.doc);
		this.doc._onFocusChange = (nodeId, focused) => {
			if (this.disposed) return;
			this.flushMutations();
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'FOCUS_CMD',
					type: 'FOCUS_CMD',
					tabId: this.tabId,
					nodeId,
					focused,
				},
				'STOMP_FOCUS_CMD',
			);
		};
		this.doc._onValueChange = (nodeId, value) => {
			if (this.disposed) return;
			this.flushMutations();
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'VALUE_SYNC',
					type: 'VALUE_SYNC',
					tabId: this.tabId,
					nodeId,
					value,
				},
				'STOMP_VALUE_SYNC',
			);
		};
		if (msg.initialLocalStorage) {
			this.applySeedLocalStorage(this.origin, msg.initialLocalStorage);
		}
		const allowSloppyScripts = true;
		const loadOrigin = this.origin;
		this.realm = new StompRealm({
			id: this.instanceId,
			origin: loadOrigin,
			url: this.url,
			allowSloppyScripts,
			evalTimeoutMs: this.evalTimeoutMs,
			debugHook: (event) => this.recordRealmDebugEvent(event),
			consoleHook: (level, args) => {
				if (level === 'error' || level === 'warn') {
					const fn =
						level === 'error'
							? globalThis.console?.error
							: globalThis.console?.warn;
					if (typeof fn === 'function') {
						const parts: string[] = [];
						for (let i = 0; i < args.length && i < 8; i++) {
							const a = args[i];
							let s: string;
							try {
								if (typeof a === 'string') {
									s = a;
								} else if (a && typeof a === 'object') {
									const err = a as { stack?: unknown; message?: unknown };
									if (typeof err.stack === 'string' && err.stack) {
										s = err.stack;
									} else if (typeof err.message === 'string' && err.message) {
										s = err.message;
									} else {
										s = String(a);
									}
								} else {
									s = String(a);
								}
							} catch {
								s = '<unformattable>';
							}
							if (s.length > 512) s = s.slice(0, 512);
							parts.push(s);
						}
						let joined: string;
						if (parts.length === 0) {
							joined = '';
						} else if (parts.length === 1) {
							joined = parts[0];
						} else {
							joined = parts[0];
							for (let i = 1; i < parts.length; i++) {
								joined += ` ${parts[i]}`;
							}
						}
						joined = joined.trim() || '<empty>';
						fn.call(
							globalThis.console,
							`[guest:${level}] ${joined.slice(0, 1500)}`,
						);
					}
				}
			},
			onLocalStorageChange: (key, _oldVal, newVal) =>
				this.handleGuestLocalStorageChange(loadOrigin, key, newVal),
		});
		this.seedRealmLocalStorage(this.realm, loadOrigin);
		if (this.ssrSuspendMode) {
			installHeapSuspendRuntime(
				this.realm.globalThis as Record<string, unknown>,
				(code) => this.realm?.evaluate(`${code}\n;undefined;`),
			);
		}
		this.offloadedFromRemote = Boolean(msg.offloadedFromRemote);
		this.bindRealmDomBridge();
		{
			const rG = this.realm.globalThis as Record<string, unknown>;
			if (
				typeof rG.setImmediate !== 'function' &&
				typeof rG.setTimeout === 'function' &&
				typeof rG.clearTimeout === 'function'
			) {
				const st = rG.setTimeout as (
					fn: (...a: unknown[]) => unknown,
					ms: number,
					...a: unknown[]
				) => number;
				const ct = rG.clearTimeout as (id: number) => void;
				rG.setImmediate = (fn: (...a: unknown[]) => unknown, ...a: unknown[]) =>
					st(fn, 0, ...a);
				rG.clearImmediate = (id: number) => ct(id);
			}
		}
		try {
			this.loadHtmlInternal(msg.html);
		} catch (err) {
			this.reportGuestScriptError(err, this.url);
			this.flushMutations();
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'RENDER_GATE',
					type: 'RENDER_GATE',
					tabId: this.tabId,
					blocked: false,
				},
				'STOMP_RENDER_GATE',
			);
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'LOAD_STATE',
					type: 'LOAD_STATE',
					tabId: this.tabId,
					loading: false,
				},
				'STOMP_LOAD_STATE',
			);
		}
		if (this.rafIdleTimer !== null) {
			clearInterval(this.rafIdleTimer);
			this.rafIdleTimer = null;
		}
		this.offloadedFromRemote = Boolean(msg.offloadedFromRemote);
		this.rafIdleReturnMs =
			typeof msg.rafIdleReturnMs === 'number' &&
			Number.isFinite(msg.rafIdleReturnMs) &&
			msg.rafIdleReturnMs > 0
				? msg.rafIdleReturnMs
				: 4000;
		this.rafMinHoldMs =
			typeof msg.rafMinHoldMs === 'number' &&
			Number.isFinite(msg.rafMinHoldMs) &&
			msg.rafMinHoldMs >= 0
				? msg.rafMinHoldMs
				: 6000;
		const nowMs = Date.now();
		this.offloadedAtMs = nowMs;
		this.lastBrowserRafAt = nowMs;
		this.returnToRemoteEmitted = false;
		if (this.offloadedFromRemote) {
			const pollMs = Math.min(
				500,
				Math.max(50, Math.floor(this.rafIdleReturnMs / 2)),
			);
			this.rafIdleTimer = setInterval(() => {
				if (this.disposed || this.returnToRemoteEmitted) {
					if (this.rafIdleTimer !== null) {
						clearInterval(this.rafIdleTimer);
						this.rafIdleTimer = null;
					}
					return;
				}
				const now = Date.now();
				if (
					now - this.offloadedAtMs >= this.rafMinHoldMs &&
					now - this.lastBrowserRafAt >= this.rafIdleReturnMs
				) {
					this.returnToRemoteEmitted = true;
					if (this.rafIdleTimer !== null) {
						clearInterval(this.rafIdleTimer);
						this.rafIdleTimer = null;
					}
					const g = (this.realm?.globalThis ?? {}) as Record<string, unknown>;
					const readStore = (
						name: 'localStorage' | 'sessionStorage',
					): Record<string, string> => {
						const out: Record<string, string> = Object.create(null);
						const storage = g[name] as
							| {
									length?: number;
									key?: (i: number) => string | null;
									getItem?: (k: string) => string | null;
							  }
							| undefined;
						if (
							!storage ||
							typeof storage.key !== 'function' ||
							typeof storage.getItem !== 'function'
						) {
							return out;
						}
						const len = typeof storage.length === 'number' ? storage.length : 0;
						for (let i = 0; i < len; i++) {
							const k = storage.key(i);
							if (k === null) continue;
							const v = storage.getItem(k);
							if (v !== null) out[k] = String(v);
						}
						return out;
					};
					const docObj = g.document as { cookie?: string } | undefined;
					const cookies =
						typeof docObj?.cookie === 'string' && docObj.cookie
							? docObj.cookie
							: this.initialCookies;
					this.send(
						WIRE_OP.CUSTOM,
						{
							kind: 'MIGRATE_TO_REMOTE',
							type: 'MIGRATE_TO_REMOTE',
							tabId: this.tabId,
							url: this.url,
							reason: 'raf-idle',
							snapshot: {
								url: this.url,
								cookies,
								localStorage: readStore('localStorage'),
								sessionStorage: readStore('sessionStorage'),
							},
						},
						'VDOM_MIGRATE_TO_REMOTE',
					);
				}
			}, pollMs);
			(this.rafIdleTimer as unknown as { unref?: () => void }).unref?.();
		}
	}

	private loadHtmlInternal(html: string): void {
		if (!this.doc) return;
		const generation = this.loadGeneration;
		this.initialLayoutSynced = false;
		this.scriptsRanBeforeInitialLayout = false;
		const docRec = this.doc as unknown as Record<string, unknown>;
		docRec.readyState = 'loading';
		this.domBridge?.setCurrentScript(null);

		this.send(
			WIRE_OP.CUSTOM,
			{
				kind: 'LOAD_STATE',
				type: 'LOAD_STATE',
				tabId: this.tabId,
				loading: true,
			},
			'STOMP_LOAD_STATE',
		);

		this.rawInitialHtml = html;
		this.isParsingHtml = true;
		this.removedDuringHtmlParse.clear();
		try {
			this.doc.parseHTML(html);
		} finally {
			this.isParsingHtml = false;
			this.removedDuringHtmlParse.clear();
		}
		const heapResumable = Boolean(
			this.pendingSsrState && hasResumableHeapState(this.pendingSsrState.heap),
		);
		if (this.pendingSsrState) {
			const toHydrate = this.pendingSsrState;
			this.pendingSsrState = null;
			this.applyHydrationState(toHydrate);
		}
		if (this.doc.documentElement?.hasAttribute('data-stomp-ssr')) {
			this.doc.documentElement.removeAttribute('data-stomp-ssr');
		}
		// Remove stale server-injected dynamic <script>/<link> chunk tags when
		// booting a clean non-resumable heap (otherwise Rspack/Webpack finds the
		// existing nodes and waits forever for onload events that never fire).
		if (!heapResumable) {
			const dynamicScriptEls = this.doc.getElementsByTagName('script');
			for (let i = dynamicScriptEls.length - 1; i >= 0; i--) {
				const el = dynamicScriptEls[i];
				if (el.hasAttribute('data-vdom-dyn-script')) {
					el.parentNode?.removeChild(el);
				}
			}
		}
		const rawLinkEls = this.doc.getElementsByTagName('link');
		for (let i = rawLinkEls.length - 1; i >= 0; i--) {
			const el = rawLinkEls[i];
			if (!el.hasAttribute('data-vdom-dyn-link')) continue;
			if (!heapResumable) {
				el.parentNode?.removeChild(el);
			} else {
				el.removeAttribute('data-vdom-dyn-link');
			}
		}
		const docTitle = this.doc.title;
		if (docTitle) {
			this.emitTitleChange(docTitle);
		}
		this.emitPageMeta();
		const metaRefreshTarget = this.findZeroDelayMetaRefresh();
		if (metaRefreshTarget && this.metaRefreshCount < 5) {
			this.metaRefreshCount++;
			this.emitNavigate(metaRefreshTarget, { method: 'GET' });
			return;
		}
		this.metaRefreshCount = 0;

		// Preload scanner pass: kick off parallel fetches for <link rel="stylesheet">,
		// <link rel="preload" as="script"|"style">, <link rel="modulepreload">, and
		// inline <style> @import rules before executing any scripts.
		const links: VirtualElement[] = [];
		const docLinkEls = this.doc.getElementsByTagName('link');
		for (let i = 0; i < docLinkEls.length; i++) {
			links.push(docLinkEls[i]);
		}
		for (const sr of this.doc._shadowRoots) {
			const srLinks = sr.querySelectorAll('link');
			for (let i = 0; i < srLinks.length; i++) {
				links.push(srLinks[i]);
			}
		}
		const blockingSheetPromises: Promise<void>[] = [];
		let cachedBaseHost: string | undefined;
		const adTrackerHostOf = (href: string): string => {
			if (
				href.length > 0 &&
				href.charCodeAt(0) === 47 &&
				href.charCodeAt(1) !== 47
			) {
				if (cachedBaseHost === undefined) {
					const fast = fastCanonicalHost(this.url);
					if (fast !== null) {
						cachedBaseHost = fast;
					} else {
						try {
							cachedBaseHost = new URL(this.url).hostname;
						} catch {
							cachedBaseHost = '';
						}
					}
				}
				return cachedBaseHost;
			}
			const hostStart = href.startsWith('https://')
				? 8
				: href.startsWith('http://')
					? 7
					: 0;
			if (hostStart !== 0) {
				let end = hostStart;
				let hasUpper = false;
				let valid = true;
				const len = href.length;
				while (end < len) {
					const c = href.charCodeAt(end);
					if (c === 47 || c === 63 || c === 35 || c === 58) break;
					if (c >= 65 && c <= 90) {
						hasUpper = true;
					} else if (!(
						(c >= 97 && c <= 122) ||
						(c >= 48 && c <= 57) ||
						c === 45 ||
						c === 46
					)) {
						valid = false;
						break;
					}
					end++;
				}
				if (valid && end > hostStart) {
					const raw = href.slice(hostStart, end);
					return hasUpper ? raw.toLowerCase() : raw;
				}
			}
			try {
				return new URL(href, this.url).hostname;
			} catch {
				return '';
			}
		};
		const isNonBlockingAdTrackerSheet = (href: string): boolean => {
			const host = adTrackerHostOf(href);
			if (!host) return false;
			if (isAdTrackerDomain(host)) return true;
			const lastDot = host.lastIndexOf('.');
			if (lastDot <= 0) return false;
			const prevDot = host.lastIndexOf('.', lastDot - 1);
			return prevDot !== -1 && isAdTrackerDomain(host.slice(prevDot + 1));
		};
		const preloadHints: Array<{
			el: VirtualElement;
			url: string;
			kind: 'script' | 'stylesheet';
		}> = [];
		for (let i = 0; i < links.length; i++) {
			const linkEl = links[i];
			const sheetPromise = this.maybeLoadStylesheetLink(linkEl, generation);
			if (sheetPromise) {
				const media = linkEl.getAttribute('media');
				const href = (linkEl.getAttribute('href') ?? '').trim();
				const relLower = (linkEl.getAttribute('rel') ?? '')
					.trim()
					.toLowerCase();
				const isAlternate =
					relLower === 'alternate' || hasRelToken(relLower, 'alternate');
				const isDisabled = linkEl.hasAttribute('disabled');
				if (
					(media === null || !isNonBlockingMedia(media)) &&
					!isAlternate &&
					!isDisabled &&
					!isNonBlockingAdTrackerSheet(href)
				) {
					blockingSheetPromises.push(sheetPromise);
				}
				continue;
			}
			const preloadKind = getPreloadLinkKind(linkEl);
			if (preloadKind) {
				const href = (linkEl.getAttribute('href') ?? '').trim();
				if (href) {
					const resolvedUrl = resolveUrlAgainst(href, this.url);
					preloadHints.push({
						el: linkEl,
						url: resolvedUrl,
						kind: preloadKind,
					});
				}
			}
		}

		// Resolve @import rules inside parser-inserted <style> elements asynchronously.
		const styleEls = this.doc.getElementsByTagName('style');
		for (let i = 0; i < styleEls.length; i++) {
			const styleEl = styleEls[i];
			const rawCss = styleEl.textContent;
			if (rawCss && rawCss.includes('@import')) {
				const styleSheetId = this.styleSheetIds.get(styleEl.nodeId);
				if (styleSheetId !== undefined) {
					const readySrc = (
						styleEl.getAttribute('data-ready-src') ?? ''
					).trim();
					const styleBaseUrl = readySrc
						? resolveUrlAgainst(readySrc, this.url)
						: this.url;
					void this.resolveCssImports(
						rawCss,
						styleBaseUrl,
						generation,
						new Set([styleBaseUrl]),
						0,
					).then((resolvedCss) => {
						if (
							this.disposed ||
							generation !== this.loadGeneration ||
							!this.styleEngine ||
							!this.mutationRing ||
							resolvedCss === rawCss
						) {
							return;
						}
						this.styleEngine.removeStylesheet(styleSheetId);
						const { sheetId } = this.styleEngine.addStylesheet(resolvedCss, {
							baseUrl: styleBaseUrl,
							namespaceCustomProps: true,
							scopeViewportUnits: true,
						});
						this.styleSheetIds.set(styleEl.nodeId, sheetId);
						this.pushMutation({
							op: MUTATION_OP.SET_SHEET,
							sheetId: styleSheetId,
							cssText: '',
						});
						const safeBase = safeCssBaseCommentUrl(styleBaseUrl);
						this.pushMutation({
							op: MUTATION_OP.SET_SHEET,
							sheetId,
							cssText: `/*@vdom-base:${safeBase}*/\n${resolvedCss}`,
						});
						this.flushMutationsOrSheets();
					});
				}
			}
		}

		if (blockingSheetPromises.length > 0) {
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'RENDER_GATE',
					type: 'RENDER_GATE',
					tabId: this.tabId,
					blocked: true,
				},
				'STOMP_RENDER_GATE',
			);
			this.flushMutations();
			if (this.activeRenderGateTimer !== null) {
				clearTimeout(this.activeRenderGateTimer);
				this.activeRenderGateTimer = null;
			}
			const gateTimeout = new Promise<void>((resolve) => {
				this.activeRenderGateTimer = setTimeout(() => {
					this.activeRenderGateTimer = null;
					resolve();
				}, RENDER_GATE_MAX_WAIT_MS);
			});
			const sheetsSettled = Promise.race([
				Promise.allSettled(blockingSheetPromises).then(() => undefined),
				gateTimeout,
			]);
			this.pendingBlockingSheetsPromise = sheetsSettled;
			void sheetsSettled.then(() => {
				if (this.pendingBlockingSheetsPromise === sheetsSettled) {
					this.pendingBlockingSheetsPromise = null;
				}
				if (this.activeRenderGateTimer !== null) {
					clearTimeout(this.activeRenderGateTimer);
					this.activeRenderGateTimer = null;
				}
				if (this.disposed || generation !== this.loadGeneration) return;
				this.flushMutations();
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: 'RENDER_GATE',
						type: 'RENDER_GATE',
						tabId: this.tabId,
						blocked: false,
					},
					'STOMP_RENDER_GATE',
				);
			});
		} else {
			this.flushMutations();
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'RENDER_GATE',
					type: 'RENDER_GATE',
					tabId: this.tabId,
					blocked: false,
				},
				'STOMP_RENDER_GATE',
			);
		}

		// Parse <script type="importmap"> elements before any module scripts run.
		const scripts = this.doc.getElementsByTagName('script');
		for (let i = 0; i < scripts.length; i++) {
			const scriptEl = scripts[i];
			if (isImportMapScriptType(scriptEl.getAttribute('type'))) {
				this.parseImportMapElement(scriptEl);
			}
		}

		// Collect deferred classic and module scripts and start their fetches in
		// parallel while blocking/inline classic scripts execute in document order.
		// Parser-inserted <script async> elements also preload eagerly, but their
		// execution is gated until executeParsedScripts reaches their document-order
		// position so earlier blocking scripts (e.g. inline definitions of onload
		// callbacks like DuckDuckGo's DeepPreloaderV2) always run first.
		const deferredQueue: DeferredScriptEntry[] = [];
		const blockingScripts: VirtualElement[] = [];
		this.pendingAsyncScriptLaunchers.clear();

		for (let i = 0; i < scripts.length; i++) {
			const scriptEl = scripts[i];
			if (this.executedScripts.has(scriptEl)) continue;
			if (scriptEl.hasAttribute('data-vdom-dyn-script')) {
				scriptEl.removeAttribute('data-vdom-dyn-script');
				this.executedScripts.add(scriptEl);
				continue;
			}
			const typeAttr = scriptEl.getAttribute('type');
			const preSrc = (scriptEl.getAttribute('src') ?? '').trim();
			const preKey = computeSsrScriptKey(
				preSrc,
				preSrc ? '' : scriptEl.textContent,
				this.url,
			);
			if (this.skipScriptKeys.has(preKey)) {
				const needsGlobalEnv =
					!preSrc &&
					scriptEl.textContent.includes('GLOBAL_ENV') &&
					GLOBAL_ENV_ASSIGN_RE.test(scriptEl.textContent) &&
					!(this.realm?.globalThis as Record<string, unknown> | undefined)
						?.GLOBAL_ENV;
				if (!needsGlobalEnv) {
					this.executedScripts.add(scriptEl);
					continue;
				}
			}

			if (isModuleScriptType(typeAttr)) {
				const srcAttr = (scriptEl.getAttribute('src') ?? '').trim();
				const isAsync = scriptEl.hasAttribute('async');
				if (isAsync) {
					this.executedScripts.add(scriptEl);
					this.queueAsyncModuleScript(scriptEl, srcAttr, generation);
					blockingScripts.push(scriptEl);
				} else if (srcAttr) {
					this.executedScripts.add(scriptEl);
					const resolvedUrl = resolveUrlAgainst(srcAttr, this.url);
					const codePromise = this.preloadResource(
						resolvedUrl,
						'script',
						'high',
						true,
					).then((res) => (res.ok ? res.code : '__STOMP_LOAD_ERROR__'));
					deferredQueue.push({
						el: scriptEl,
						kind: 'module',
						url: resolvedUrl,
						codePromise,
					});
				} else {
					this.executedScripts.add(scriptEl);
					const inlineCode = scriptEl.textContent;
					const inlineUrl = `${this.url}#inline-module-${this.nextInlineModuleId++}`;
					deferredQueue.push({
						el: scriptEl,
						kind: 'module',
						url: inlineUrl,
						codePromise: Promise.resolve(inlineCode),
					});
				}
				continue;
			}

			if (!isExecutableScriptType(typeAttr)) continue;
			if (scriptEl.hasAttribute('nomodule')) continue;

			const srcAttr = (scriptEl.getAttribute('src') ?? '').trim();
			if (srcAttr && scriptEl.hasAttribute('async')) {
				this.executedScripts.add(scriptEl);
				const resolvedUrl = resolveUrlAgainst(srcAttr, this.url);
				this.queueAsyncClassicScript(scriptEl, resolvedUrl, generation);
				blockingScripts.push(scriptEl);
				continue;
			}

			if (srcAttr && scriptEl.hasAttribute('defer')) {
				this.executedScripts.add(scriptEl);
				const resolvedUrl = resolveUrlAgainst(srcAttr, this.url);
				const codePromise = this.preloadResource(
					resolvedUrl,
					'script',
					'high',
					true,
				).then((res) => (res.ok ? res.code : '__STOMP_LOAD_ERROR__'));
				deferredQueue.push({
					el: scriptEl,
					kind: 'classic',
					url: resolvedUrl,
					codePromise,
				});
				continue;
			}

			if (srcAttr) {
				const resolvedUrl = resolveUrlAgainst(srcAttr, this.url);
				if (!this.preloadedBlockingScripts.has(scriptEl)) {
					this.preloadedBlockingScripts.set(scriptEl, {
						url: resolvedUrl,
						promise: this.startPreloadScript(resolvedUrl),
					});
				}
			}

			blockingScripts.push(scriptEl);
		}

		// Queue speculative <link rel="preload"> / <link rel="modulepreload"> hints
		// AFTER actual <script> elements so execution-ordered scripts are never
		// starved behind reverse-ordered preload hints (e.g. Discord's 311 preloads).
		// Dispatch load/error on completion so the standard async-CSS pattern
		// (<link rel="preload" as="style" onload="this.onload=null;this.rel='stylesheet'">)
		// promotes the preloaded sheet into a real stylesheet.
		for (let i = 0; i < preloadHints.length; i++) {
			const hint = preloadHints[i];
			void this.preloadResource(hint.url, hint.kind, 'low', false)
				.then((res) => {
					if (
						this.disposed ||
						generation !== this.loadGeneration ||
						!hint.el.isConnected
					) {
						return;
					}
					hint.el.dispatchEvent(
						new VirtualEvent(res.ok ? 'load' : 'error', {
							bubbles: false,
							cancelable: false,
						}),
					);
				})
				.catch(() => {
					// preload hint rejected during teardown
				});
		}

		// Execute blocking/inline classic scripts in document order, then deferred
		// classic and module scripts, then DOMContentLoaded + load.
		void this.executeParsedScripts(
			blockingScripts,
			0,
			generation,
			deferredQueue,
		);
	}

	private parseImportMapElement(scriptEl: VirtualElement): void {
		if (this.executedScripts.has(scriptEl)) return;
		this.executedScripts.add(scriptEl);
		const raw = scriptEl.textContent.trim();
		if (!raw) return;
		try {
			const parsed = JSON.parse(raw) as {
				imports?: unknown;
				scopes?: unknown;
			};
			if (!parsed || typeof parsed !== 'object') return;
			const hasOwn = Object.prototype.hasOwnProperty;
			if (parsed.imports && typeof parsed.imports === 'object') {
				const imports = parsed.imports as Record<string, unknown>;
				for (const spec in imports) {
					if (!hasOwn.call(imports, spec)) continue;
					const target = imports[spec];
					if (typeof target === 'string') {
						this.importMap.imports[spec] = resolveUrlAgainst(target, this.url);
					}
				}
			}
			if (parsed.scopes && typeof parsed.scopes === 'object') {
				const scopes = parsed.scopes as Record<string, unknown>;
				for (const scopePrefix in scopes) {
					if (!hasOwn.call(scopes, scopePrefix)) continue;
					const scopeEntries = scopes[scopePrefix];
					if (!scopeEntries || typeof scopeEntries !== 'object') continue;
					const resolvedScope = resolveUrlAgainst(scopePrefix, this.url);
					const targetMap = hasOwn.call(this.importMap.scopes, resolvedScope)
						? this.importMap.scopes[resolvedScope]
						: (this.importMap.scopes[resolvedScope] = Object.create(null));
					const entries = scopeEntries as Record<string, unknown>;
					for (const spec in entries) {
						if (!hasOwn.call(entries, spec)) continue;
						const target = entries[spec];
						if (typeof target === 'string') {
							targetMap[spec] = resolveUrlAgainst(target, this.url);
						}
					}
				}
			}
		} catch (err) {
			this.reportGuestScriptError(err, `${this.url}#importmap`);
		}
	}

	private matchSpecifierInMap(
		specifier: string,
		map: Record<string, string>,
	): string | null {
		if (Object.prototype.hasOwnProperty.call(map, specifier)) {
			return map[specifier];
		}
		let bestKey = '';
		let bestLen = 0;
		for (const key in map) {
			if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
			const kl = key.length;
			if (
				kl > bestLen &&
				key.charCodeAt(kl - 1) === 47 &&
				specifier.startsWith(key)
			) {
				bestKey = key;
				bestLen = kl;
			}
		}
		if (bestKey) {
			return `${map[bestKey]}${specifier.slice(bestKey.length)}`;
		}
		return null;
	}

	private resolveModuleSpecifier(
		specifier: string,
		referrerUrl: string,
	): string {
		// Check matching scopes from most specific (longest prefix) to least.
		const scopes = this.importMap.scopes;
		let matchedScopes: string[] | null = null;
		for (const prefix in scopes) {
			if (!Object.prototype.hasOwnProperty.call(scopes, prefix)) continue;
			if (
				referrerUrl === prefix ||
				(prefix.endsWith('/') && referrerUrl.startsWith(prefix))
			) {
				if (matchedScopes === null) matchedScopes = [prefix];
				else matchedScopes.push(prefix);
			}
		}
		if (matchedScopes !== null) {
			if (matchedScopes.length === 1) {
				const matched = this.matchSpecifierInMap(
					specifier,
					scopes[matchedScopes[0]],
				);
				if (matched !== null) return matched;
			} else {
				let longestIdx = 0;
				let longestLen = matchedScopes[0].length;
				for (let i = 1; i < matchedScopes.length; i++) {
					const l = matchedScopes[i].length;
					if (l > longestLen) {
						longestLen = l;
						longestIdx = i;
					}
				}
				const longest = matchedScopes[longestIdx];
				const firstMatched = this.matchSpecifierInMap(
					specifier,
					scopes[longest],
				);
				if (firstMatched !== null) return firstMatched;
				if (matchedScopes.length > 1) {
					let sorted = true;
					for (let i = 1; i < matchedScopes.length; i++) {
						if (matchedScopes[i].length > matchedScopes[i - 1].length) {
							sorted = false;
							break;
						}
					}
					if (!sorted) matchedScopes.sort((a, b) => b.length - a.length);
				}
				for (let i = 0; i < matchedScopes.length; i++) {
					const scope = matchedScopes[i];
					if (scope === longest) continue;
					const matched = this.matchSpecifierInMap(specifier, scopes[scope]);
					if (matched !== null) return matched;
				}
			}
		}

		const topMatched = this.matchSpecifierInMap(
			specifier,
			this.importMap.imports,
		);
		if (topMatched !== null) return topMatched;

		return resolveUrlAgainst(specifier, referrerUrl || this.url);
	}

	private async loadAndEvaluateModule(
		specifier: string,
		referrerUrl: string,
		generation: number,
		ancestors: Set<string>,
	): Promise<Record<string, unknown>> {
		if (this.disposed || generation !== this.loadGeneration || !this.realm) {
			return {};
		}
		const resolvedUrl = this.resolveModuleSpecifier(specifier, referrerUrl);
		// Circular dependency: return the live exports object immediately.
		if (ancestors.has(resolvedUrl)) {
			return this.moduleCache.get(resolvedUrl) ?? {};
		}
		const pending = this.modulePending.get(resolvedUrl);
		if (pending) {
			return pending;
		}
		const cached = this.moduleCache.get(resolvedUrl);
		if (cached) {
			return cached;
		}

		const exportsObj: Record<string, unknown> = {};
		this.moduleCache.set(resolvedUrl, exportsObj);

		const runPromise = (async (): Promise<Record<string, unknown>> => {
			const res = await this.preloadResource(resolvedUrl, 'script');
			if (!res.ok) {
				throw new Error(`Failed to fetch module ${resolvedUrl}`);
			}
			const source = res.code;
			if (this.disposed || generation !== this.loadGeneration || !this.realm) {
				return exportsObj;
			}
			const nextAncestors = new Set(ancestors);
			nextAncestors.add(resolvedUrl);
			await this.evaluateModuleSource(
				source,
				resolvedUrl,
				exportsObj,
				generation,
				nextAncestors,
			);
			return exportsObj;
		})();

		this.modulePending.set(resolvedUrl, runPromise);
		try {
			return await runPromise;
		} finally {
			this.modulePending.delete(resolvedUrl);
		}
	}

	private async evaluateModuleSource(
		source: string,
		moduleUrl: string,
		exportsObj: Record<string, unknown>,
		generation: number,
		ancestors: Set<string>,
	): Promise<void> {
		if (this.disposed || generation !== this.loadGeneration || !this.realm) {
			return;
		}
		if (isRawJsonObjectPayload(source)) {
			return;
		}
		const staticSpecs = new Set<string>();
		const transformed = transformEsmToAsyncBody(source, staticSpecs);
		// Kick off parallel preloads for static imports/re-exports before awaiting
		// evaluation order sequentially so module graphs do not serialize on RTT.
		if (staticSpecs.size > 0) {
			for (const spec of staticSpecs) {
				try {
					const resolved = this.resolveModuleSpecifier(spec, moduleUrl);
					if (
						resolved &&
						!this.moduleCache.has(resolved) &&
						!this.modulePending.has(resolved) &&
						isHttpOrHttpsUrl(resolved)
					) {
						void this.preloadResource(resolved, 'script');
					}
				} catch {
					// Ignore unresolvable specifier; evaluation will report the real error.
				}
			}
		}
		let modPromise: Promise<void> | null = null;
		const ctxKey = '__stompModCtx__';

		this.realm.installGlobals((g) => {
			Object.defineProperty(g, ctxKey, {
				value: {
					exports: exportsObj,
					importFn: (spec: string) =>
						this.loadAndEvaluateModule(spec, moduleUrl, generation, ancestors),
					importMeta: {
						url: moduleUrl,
						resolve: (spec: string) =>
							this.resolveModuleSpecifier(spec, moduleUrl),
					},
					setPromise: (p: Promise<void>) => {
						modPromise = p;
					},
				},
				writable: true,
				configurable: true,
				enumerable: false,
			});
		});

		const wrapper = `(function(__ctx){
	delete globalThis.${ctxKey};
	__ctx.setPromise((async function(exports, __import, __importMeta) {
		'use strict';
		${transformed}
	})(__ctx.exports, __ctx.importFn, __ctx.importMeta));
})(globalThis.${ctxKey});\nundefined;`;

		this.realm.evaluate(wrapper);
		if (modPromise) {
			await modPromise;
		}
	}

	private async runModuleScriptElement(
		scriptEl: VirtualElement,
		code: string,
		moduleUrl: string,
		generation: number,
	): Promise<void> {
		if (
			this.disposed ||
			generation !== this.loadGeneration ||
			!this.doc ||
			!this.realm
		) {
			return;
		}
		const srcAttr = (scriptEl.getAttribute('src') ?? '').trim();
		const scriptKey = computeSsrScriptKey(
			srcAttr,
			srcAttr ? '' : code,
			this.url,
		);
		if (this.skipScriptKeys.has(scriptKey)) {
			const needsGlobalEnv =
				!srcAttr &&
				code.includes('GLOBAL_ENV') &&
				GLOBAL_ENV_ASSIGN_RE.test(code) &&
				!(this.realm.globalThis as Record<string, unknown>).GLOBAL_ENV;
			if (!needsGlobalEnv) {
				return;
			}
		}
		// Module scripts have document.currentScript === null per HTML spec.
		if (!this.initialLayoutSynced) {
			this.scriptsRanBeforeInitialLayout = true;
		}
		this.currentScriptExecGen++;
		this.domBridge?.setCurrentScript(null);

		// ES modules are evaluated at most once per resolved URL in the document's
		// module map (HTML spec). Duplicate <script type="module" src="..."> tags
		// must reuse the pending/cached module instead of re-transforming and
		// re-evaluating the same bundle.
		const pending = srcAttr ? this.modulePending.get(moduleUrl) : undefined;
		if (pending) {
			try {
				await pending;
				this.executedScriptKeys.add(scriptKey);
				if (scriptEl.hasAttribute('src')) {
					scriptEl.dispatchEvent(
						new VirtualEvent('load', { bubbles: false, cancelable: false }),
					);
				}
			} catch (err) {
				this.reportGuestScriptError(err, moduleUrl);
				if (scriptEl.hasAttribute('src')) {
					scriptEl.dispatchEvent(
						new VirtualEvent('error', { bubbles: false, cancelable: false }),
					);
				}
			}
			this.flushMutations();
			return;
		}
		if (srcAttr && this.moduleCache.has(moduleUrl)) {
			this.executedScriptKeys.add(scriptKey);
			if (scriptEl.hasAttribute('src')) {
				scriptEl.dispatchEvent(
					new VirtualEvent('load', { bubbles: false, cancelable: false }),
				);
			}
			return;
		}

		const exportsObj: Record<string, unknown> = {};
		this.moduleCache.set(moduleUrl, exportsObj);
		const ancestors = new Set<string>([moduleUrl]);
		const runPromise = (async (): Promise<Record<string, unknown>> => {
			await this.evaluateModuleSource(
				code,
				moduleUrl,
				exportsObj,
				generation,
				ancestors,
			);
			return exportsObj;
		})();
		if (srcAttr) {
			this.modulePending.set(moduleUrl, runPromise);
		}
		try {
			await runPromise;
			this.executedScriptKeys.add(scriptKey);
			if (scriptEl.hasAttribute('src')) {
				scriptEl.dispatchEvent(
					new VirtualEvent('load', { bubbles: false, cancelable: false }),
				);
			}
			this.flushMutations();
		} catch (err) {
			this.reportGuestScriptError(err, moduleUrl);
			if (scriptEl.hasAttribute('src')) {
				scriptEl.dispatchEvent(
					new VirtualEvent('error', { bubbles: false, cancelable: false }),
				);
			}
			this.flushMutations();
		} finally {
			if (srcAttr) {
				this.modulePending.delete(moduleUrl);
			}
		}
	}

	private launchAsyncModuleScript(
		scriptEl: VirtualElement,
		srcAttr: string,
		generation: number,
	): void {
		if (srcAttr) {
			const resolvedUrl = resolveUrlAgainst(srcAttr, this.url);
			void this.preloadResource(resolvedUrl, 'script')
				.then((res) => {
					if (
						this.disposed ||
						generation !== this.loadGeneration ||
						!this.doc
					) {
						return;
					}
					if (!res.ok) {
						console.warn(`[vdom] module script load failed: ${resolvedUrl}`);
						scriptEl.dispatchEvent(
							new VirtualEvent('error', { bubbles: false, cancelable: false }),
						);
						return;
					}
					return this.runModuleScriptElement(
						scriptEl,
						res.code,
						resolvedUrl,
						generation,
					);
				})
				.catch(() => {
					// preload or module script execution rejected
				});
			return;
		}
		const inlineUrl = `${this.url}#inline-module-${this.nextInlineModuleId++}`;
		void this.runModuleScriptElement(
			scriptEl,
			scriptEl.textContent,
			inlineUrl,
			generation,
		);
	}

	private async executeDeferredScripts(
		queue: DeferredScriptEntry[],
		generation: number,
	): Promise<void> {
		// Wait for all deferred script payloads (already fetching in parallel)
		// before executing the queue in document order so a macrotask/MessageChannel
		// scheduled by an early runtime chunk (e.g. Next.js/Turbopack) cannot
		// hydrate before later deferred page/manifest chunks have registered.
		// Overlap compartment lowering and Cache API hydration with slower
		// network fetches as each chunk lands.
		const hydrationPromise = hydratePersistentLowerCache();
		const codes = await Promise.all(
			queue.map(async (entry) => {
				const [code] = await Promise.all([entry.codePromise, hydrationPromise]);
				if (
					code !== '__STOMP_LOAD_ERROR__' &&
					entry.kind !== 'module' &&
					!this.disposed &&
					generation === this.loadGeneration &&
					this.doc &&
					code.length <= 4 * 1024 * 1024
				) {
					try {
						const srcAttr = entry.el.getAttribute('src');
						const docBaseUrl =
							this.doc.baseURI && this.doc.baseURI !== 'about:blank'
								? this.doc.baseURI
								: this.url;
						const scriptBaseUrl = srcAttr ? entry.url : docBaseUrl;
						const classicCode = code.includes('import')
							? rewriteClassicDynamicImports(
									code,
									`globalThis.__stompDynImport__(${JSON.stringify(scriptBaseUrl)})`,
								)
							: code;
						lowerCompartmentScript(classicCode, { allowSloppy: true });
					} catch {
						// Ignore speculative lowering errors; execution path handles diagnostics.
					}
				}
				return code;
			}),
		);
		let workSinceYieldMs = 0;
		let workSinceMacroYieldMs = 0;
		for (let i = 0; i < queue.length; i++) {
			if (this.disposed || generation !== this.loadGeneration || !this.doc) {
				return;
			}
			const entry = queue[i];
			const code = codes[i];
			if (code === '__STOMP_LOAD_ERROR__') {
				console.warn(`[vdom] deferred script load failed: ${entry.url}`);
				entry.el.dispatchEvent(
					new VirtualEvent('error', { bubbles: false, cancelable: false }),
				);
				continue;
			}
			if (entry.kind === 'module') {
				await this.runModuleScriptElement(
					entry.el,
					code,
					entry.url,
					generation,
				);
			} else {
				const runStartMs = Date.now();
				this.runScriptElement(entry.el, code, entry.url);
				const elapsedMs = Date.now() - runStartMs;
				workSinceYieldMs += elapsedMs;
				workSinceMacroYieldMs += elapsedMs;
				entry.el.dispatchEvent(
					new VirtualEvent('load', { bubbles: false, cancelable: false }),
				);
				this.scheduleMutationFlush();
			}
			this.releaseConsumedPreload(entry.url, 'script');
			// Yield a microtask after 50ms of deferred script work so resolved
			// async continuations and mutation flushes drain without yielding
			// behind guest setTimeout(0) loops that can starve deferred scripts.
			if (workSinceMacroYieldMs >= 400 && i + 1 < queue.length) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 0);
				});
				if (this.disposed || generation !== this.loadGeneration || !this.doc) {
					return;
				}
				workSinceYieldMs = 0;
				workSinceMacroYieldMs = 0;
			} else if (workSinceYieldMs >= 50 && i + 1 < queue.length) {
				await Promise.resolve();
				if (this.disposed || generation !== this.loadGeneration || !this.doc) {
					return;
				}
				workSinceYieldMs = 0;
			}
		}

		await this.fireDocumentReadyEvents(generation);
	}

	private recordRealmDebugEvent(event: MembraneDebugEvent): void {
		if (event.direction !== 'realm-to-host') return;
		const realmErr: { realmId: string; message: string; stack?: string } = {
			realmId: event.realmId,
			message: event.message,
		};
		if (event.stack) realmErr.stack = event.stack;
		this.lastRealmError = realmErr;
	}

	private reportGuestScriptError(err: unknown, filename?: string): void {
		const message =
			err instanceof Error ? err.message : String(err ?? 'Script error');
		const resolvedFilename = filename ?? this.url;
		const lastErr = this.lastRealmError;
		this.lastRealmError = null;
		const guestStack =
			lastErr?.stack &&
			(message.includes(lastErr.message) ||
				message.startsWith('Cross-realm error:'))
				? lastErr.stack
				: undefined;
		if (typeof console !== 'undefined' && typeof console.error === 'function') {
			if (guestStack) {
				console.error(
					`[vdomWorker] guest script error (${resolvedFilename}):`,
					err,
					`\n--- guest stack (${lastErr?.realmId ?? 'realm'}) ---\n${guestStack}`,
				);
			} else {
				console.error(
					`[vdomWorker] guest script error (${resolvedFilename}):`,
					err,
				);
			}
		}
		if (!this.disposed && this.windowDispatchEvent) {
			const errorEvent = new VirtualEvent('error', {
				bubbles: false,
				cancelable: true,
			});
			const rec = errorEvent as unknown as Record<string, unknown>;
			rec.message = message;
			rec.filename = resolvedFilename;
			rec.error = err;
			try {
				this.windowDispatchEvent(errorEvent);
			} catch {
				// Ignore errors inside guest window error listeners.
			}
		}
	}

	private releaseConsumedPreload(
		url: string,
		kind: 'script' | 'stylesheet',
	): void {
		const key = `${kind}\0${url}`;
		const rec = this.preloadedResources.get(key);
		if (!rec) return;
		rec.pinned = false;
		if (rec.settled && rec.bytes > RELEASE_CONSUMED_PRELOAD_BYTES_THRESHOLD) {
			this.preloadedResources.delete(key);
			this.preloadedResourceBytes = Math.max(
				0,
				this.preloadedResourceBytes - rec.bytes,
			);
		}
	}

	private preloadResource(
		url: string,
		kind: 'script' | 'stylesheet',
		priority: 'high' | 'normal' | 'low' = 'high',
		pin = false,
	): Promise<PreloadedScriptResult> {
		const key = `${kind}\0${url}`;
		const existing = this.preloadedResources.get(key);
		if (existing) {
			if (pin) existing.pinned = true;
			// Refresh LRU position.
			this.preloadedResources.delete(key);
			this.preloadedResources.set(key, existing);
			return existing.promise;
		}
		const record = {
			promise: null as unknown as Promise<PreloadedScriptResult>,
			bytes: 0,
			settled: false,
			pinned: pin,
		};
		const evictIfNeeded = (): void => {
			if (
				this.preloadedResources.size <= MAX_PRELOADED_RESOURCES &&
				this.preloadedResourceBytes <= MAX_PRELOADED_RESOURCE_BYTES
			) {
				return;
			}
			for (const [oldKey, oldRec] of this.preloadedResources.entries()) {
				if (
					this.preloadedResources.size <= MAX_PRELOADED_RESOURCES &&
					this.preloadedResourceBytes <= MAX_PRELOADED_RESOURCE_BYTES
				) {
					break;
				}
				// Never evict in-flight or pinned boot resources (avoids 2x refetching
				// on large SPAs like Discord's 311 deferred chunks + 275 stylesheets).
				if (!oldRec.settled || oldRec.pinned) continue;
				if (this.preloadedResources.size <= 1) break;
				this.preloadedResources.delete(oldKey);
				this.preloadedResourceBytes = Math.max(
					0,
					this.preloadedResourceBytes - oldRec.bytes,
				);
			}
		};
		const runWithConcurrencyLimit = (): Promise<PreloadedScriptResult> => {
			const maxConcurrent = computePreloadConcurrency(
				this.hostMeta.hardwareConcurrency,
			);
			const startFetch = (): Promise<PreloadedScriptResult> => {
				this.activePreloadCount += 1;
				return this.loadResource(url, { kind }).then(
					(code) => {
						this.activePreloadCount = Math.max(0, this.activePreloadCount - 1);
						this.drainPreloadQueue();
						record.settled = true;
						if (this.preloadedResources.get(key) === record) {
							const bytes = code.length * 2;
							record.bytes = bytes;
							this.preloadedResourceBytes += bytes;
							evictIfNeeded();
						}
						return { ok: true as const, code };
					},
					() => {
						this.activePreloadCount = Math.max(0, this.activePreloadCount - 1);
						this.drainPreloadQueue();
						record.settled = true;
						if (this.preloadedResources.get(key) === record) {
							this.preloadedResources.delete(key);
							this.preloadedResourceBytes = Math.max(
								0,
								this.preloadedResourceBytes - record.bytes,
							);
						}
						return { ok: false as const };
					},
				);
			};
			if (this.activePreloadCount < maxConcurrent) {
				return startFetch();
			}
			const queue =
				priority === 'high'
					? this.highPriorityPreloadQueue
					: priority === 'normal'
						? this.normalPriorityPreloadQueue
						: this.preloadQueue;
			return new Promise<PreloadedScriptResult>((resolve) => {
				queue.push(() => {
					void startFetch().then(resolve);
				});
			});
		};
		const pending = runWithConcurrencyLimit();
		record.promise = pending;
		this.preloadedResources.set(key, record);
		evictIfNeeded();
		return pending;
	}

	private drainPreloadQueue(): void {
		const maxConcurrent = computePreloadConcurrency(
			this.hostMeta.hardwareConcurrency,
		);
		while (this.activePreloadCount < maxConcurrent) {
			let next: (() => void) | undefined;
			if (this.highPriorityPreloadHead < this.highPriorityPreloadQueue.length) {
				next = this.highPriorityPreloadQueue[this.highPriorityPreloadHead++];
				if (
					this.highPriorityPreloadHead >= this.highPriorityPreloadQueue.length
				) {
					this.highPriorityPreloadQueue.length = 0;
					this.highPriorityPreloadHead = 0;
				} else if (
					this.highPriorityPreloadHead >= 64 &&
					this.highPriorityPreloadHead * 2 >=
						this.highPriorityPreloadQueue.length
				) {
					this.highPriorityPreloadQueue.splice(0, this.highPriorityPreloadHead);
					this.highPriorityPreloadHead = 0;
				}
			} else if (
				this.normalPriorityPreloadHead < this.normalPriorityPreloadQueue.length
			) {
				next =
					this.normalPriorityPreloadQueue[this.normalPriorityPreloadHead++];
				if (
					this.normalPriorityPreloadHead >=
					this.normalPriorityPreloadQueue.length
				) {
					this.normalPriorityPreloadQueue.length = 0;
					this.normalPriorityPreloadHead = 0;
				} else if (
					this.normalPriorityPreloadHead >= 64 &&
					this.normalPriorityPreloadHead * 2 >=
						this.normalPriorityPreloadQueue.length
				) {
					this.normalPriorityPreloadQueue.splice(
						0,
						this.normalPriorityPreloadHead,
					);
					this.normalPriorityPreloadHead = 0;
				}
			} else if (this.preloadQueueHead < this.preloadQueue.length) {
				next = this.preloadQueue[this.preloadQueueHead++];
				if (this.preloadQueueHead >= this.preloadQueue.length) {
					this.preloadQueue.length = 0;
					this.preloadQueueHead = 0;
				} else if (
					this.preloadQueueHead >= 64 &&
					this.preloadQueueHead * 2 >= this.preloadQueue.length
				) {
					this.preloadQueue.splice(0, this.preloadQueueHead);
					this.preloadQueueHead = 0;
				}
			}
			if (!next) break;
			next();
		}
	}

	private startPreloadScript(url: string): Promise<PreloadedScriptResult> {
		return this.preloadResource(url, 'script', 'high', true);
	}

	private async resolveCssImports(
		cssText: string,
		baseUrl: string,
		generation: number,
		visited: Set<string>,
		depth: number,
	): Promise<string> {
		if (depth >= 4 || !cssText.includes('@import')) return cssText;
		const matches: Array<{
			full: string;
			start: number;
			end: number;
			url: string;
			media: string;
		}> = [];
		CSS_IMPORT_RULE_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = CSS_IMPORT_RULE_RE.exec(cssText)) !== null) {
			const rawHref = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim();
			if (!rawHref) continue;
			const resolved = resolveUrlAgainst(rawHref, baseUrl);
			matches.push({
				full: m[0],
				start: m.index,
				end: m.index + m[0].length,
				url: resolved,
				media: (m[6] ?? '').trim(),
			});
		}
		if (matches.length === 0) return cssText;
		const fetched = await Promise.all(
			matches.map(async (entry) => {
				if (visited.has(entry.url)) return '';
				visited.add(entry.url);
				const fetchImport = async (): Promise<PreloadedScriptResult> => {
					let timer: ReturnType<typeof setTimeout> | undefined;
					const clearTimer = () => {
						if (timer !== undefined) {
							clearTimeout(timer);
							timer = undefined;
						}
					};
					try {
						const preloadCall = this.preloadResource(entry.url, 'stylesheet');
						preloadCall.then(clearTimer, clearTimer);
						return await Promise.race([
							preloadCall,
							new Promise<PreloadedScriptResult>((resolve) => {
								timer = setTimeout(() => resolve({ ok: false }), 2500);
							}),
						]);
					} finally {
						clearTimer();
					}
				};
				const res = await fetchImport();
				if (
					!res.ok ||
					this.disposed ||
					generation !== this.loadGeneration ||
					!hasNonWhitespace(res.code)
				) {
					return '';
				}
				const nested = await this.resolveCssImports(
					res.code,
					entry.url,
					generation,
					visited,
					depth + 1,
				);
				const rewritten = rewriteRelativeCssUrls(nested, entry.url);
				const { layer, supports, media } = parseCssImportPrelude(entry.media);
				let wrapped = rewritten;
				if (layer !== null) {
					wrapped = layer
						? `@layer ${layer} {\n${wrapped}\n}`
						: `@layer {\n${wrapped}\n}`;
				}
				if (supports !== null) {
					wrapped = `@supports ${supports} {\n${wrapped}\n}`;
				}
				if (media) {
					wrapped = `@media ${media} {\n${wrapped}\n}`;
				}
				return wrapped;
			}),
		);
		let out = '';
		let cursor = 0;
		for (let i = 0; i < matches.length; i++) {
			if (matches[i].start > cursor) {
				out += cssText.slice(cursor, matches[i].start);
			}
			if (fetched[i]) out += fetched[i];
			cursor = matches[i].end;
		}
		if (cursor < cssText.length) {
			out += cssText.slice(cursor);
		}
		return out;
	}

	private queueAsyncModuleScript(
		scriptEl: VirtualElement,
		srcAttr: string,
		generation: number,
	): void {
		if (srcAttr) {
			const resolvedUrl = resolveUrlAgainst(srcAttr, this.url);
			void this.preloadResource(resolvedUrl, 'script');
		}
		this.pendingAsyncScriptLaunchers.set(scriptEl, () => {
			this.launchAsyncModuleScript(scriptEl, srcAttr, generation);
		});
	}

	private queueAsyncClassicScript(
		scriptEl: VirtualElement,
		resolvedUrl: string,
		generation: number,
	): void {
		let settledRes: PreloadedScriptResult | null = null;
		let armed = false;
		const runAsync = (res: PreloadedScriptResult): void => {
			if (this.disposed || generation !== this.loadGeneration || !this.doc) {
				return;
			}
			if (!res.ok) {
				scriptEl.dispatchEvent(
					new VirtualEvent('error', { bubbles: false, cancelable: false }),
				);
				return;
			}
			this.runScriptElement(scriptEl, res.code, resolvedUrl);
			this.releaseConsumedPreload(resolvedUrl, 'script');
			scriptEl.dispatchEvent(
				new VirtualEvent('load', { bubbles: false, cancelable: false }),
			);
			this.flushMutationsOrSheets();
		};
		void this.preloadResource(resolvedUrl, 'script')
			.then((res) => {
				settledRes = res;
				if (armed) {
					runAsync(res);
				}
			})
			.catch(() => {
				// preload rejected during teardown
			});
		this.pendingAsyncScriptLaunchers.set(scriptEl, () => {
			armed = true;
			if (settledRes !== null) {
				runAsync(settledRes);
			}
		});
	}

	private launchPendingAsyncScript(scriptEl: VirtualElement): number {
		const launch = this.pendingAsyncScriptLaunchers.get(scriptEl);
		if (!launch) return 0;
		this.pendingAsyncScriptLaunchers.delete(scriptEl);
		const runStartMs = Date.now();
		launch();
		return Date.now() - runStartMs;
	}

	private async executeParsedScripts(
		scripts: VirtualElement[],
		startIndex: number,
		generation: number,
		deferredQueue: DeferredScriptEntry[],
	): Promise<void> {
		// Preload any remaining external blocking scripts in parallel while preserving
		// strict document execution order below.
		for (let p = startIndex; p < scripts.length; p++) {
			const el = scripts[p];
			if (this.executedScripts.has(el)) continue;
			if (!isExecutableScriptType(el.getAttribute('type'))) continue;
			if (el.hasAttribute('nomodule')) continue;
			const preloadSrc = (el.getAttribute('src') ?? '').trim();
			if (preloadSrc && !this.preloadedBlockingScripts.has(el)) {
				const resolvedUrl = resolveUrlAgainst(preloadSrc, this.url);
				this.preloadedBlockingScripts.set(el, {
					url: resolvedUrl,
					promise: this.startPreloadScript(resolvedUrl),
				});
			}
		}

		let workSinceYieldMs = 0;
		let workSinceMacroYieldMs = 0;
		for (let i = startIndex; i < scripts.length; i++) {
			if (this.disposed || generation !== this.loadGeneration || !this.doc) {
				return;
			}
			const scriptEl = scripts[i];
			if (this.pendingAsyncScriptLaunchers.has(scriptEl)) {
				workSinceYieldMs += this.launchPendingAsyncScript(scriptEl);
				continue;
			}
			if (this.executedScripts.has(scriptEl)) continue;
			if (!isExecutableScriptType(scriptEl.getAttribute('type'))) continue;
			if (scriptEl.hasAttribute('nomodule')) continue;

			const srcAttr = (scriptEl.getAttribute('src') ?? '').trim();
			if (srcAttr) {
				this.executedScripts.add(scriptEl);
				const resolvedUrl = resolveUrlAgainst(srcAttr, this.url);
				const preloaded = this.preloadedBlockingScripts.get(scriptEl);
				this.preloadedBlockingScripts.delete(scriptEl);
				let code: string;
				if (preloaded && preloaded.url === resolvedUrl) {
					const res = await preloaded.promise;
					if (
						this.disposed ||
						generation !== this.loadGeneration ||
						!this.doc
					) {
						return;
					}
					if (!res.ok) {
						scriptEl.dispatchEvent(
							new VirtualEvent('error', {
								bubbles: false,
								cancelable: false,
							}),
						);
						continue;
					}
					code = res.code;
				} else {
					const res = await this.preloadResource(resolvedUrl, 'script');
					if (
						this.disposed ||
						generation !== this.loadGeneration ||
						!this.doc
					) {
						return;
					}
					if (!res.ok) {
						scriptEl.dispatchEvent(
							new VirtualEvent('error', {
								bubbles: false,
								cancelable: false,
							}),
						);
						continue;
					}
					code = res.code;
				}
				if (this.disposed || generation !== this.loadGeneration || !this.doc) {
					return;
				}
				const runStartMs = Date.now();
				this.runScriptElement(scriptEl, code, resolvedUrl);
				const elapsedMs = Date.now() - runStartMs;
				workSinceYieldMs += elapsedMs;
				workSinceMacroYieldMs += elapsedMs;
				this.releaseConsumedPreload(resolvedUrl, 'script');
				scriptEl.dispatchEvent(
					new VirtualEvent('load', { bubbles: false, cancelable: false }),
				);
				this.scheduleMutationFlush();
				this.releaseConsumedPreload(resolvedUrl, 'script');
				// Yield a microtask after heavy cached external scripts so
				// completed <script async> / fetch continuations drain promptly
				// without yielding behind guest setTimeout(0) loops (which can
				// starve parser-blocking scripts for many seconds) while
				// preserving strict sequential blocking-script order.
				if (
					workSinceMacroYieldMs >= 400 &&
					(i + 1 < scripts.length || deferredQueue.length > 0)
				) {
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 0);
					});
					if (
						this.disposed ||
						generation !== this.loadGeneration ||
						!this.doc
					) {
						return;
					}
					workSinceYieldMs = 0;
					workSinceMacroYieldMs = 0;
				} else if (
					workSinceYieldMs >= 50 &&
					(i + 1 < scripts.length || deferredQueue.length > 0)
				) {
					await Promise.resolve();
					if (
						this.disposed ||
						generation !== this.loadGeneration ||
						!this.doc
					) {
						return;
					}
					workSinceYieldMs = 0;
				}
				continue;
			}

			const inlineCode = scriptEl.textContent;
			this.executedScripts.add(scriptEl);
			if (hasNonWhitespace(inlineCode)) {
				const runStartMs = Date.now();
				this.runScriptElement(
					scriptEl,
					inlineCode,
					`${this.url}#inline-script`,
				);
				const elapsedMs = Date.now() - runStartMs;
				workSinceYieldMs += elapsedMs;
				workSinceMacroYieldMs += elapsedMs;
				this.scheduleMutationFlush();
			}
		}

		if (deferredQueue.length > 0) {
			await this.executeDeferredScripts(deferredQueue, generation);
			return;
		}

		await this.fireDocumentReadyEvents(generation);
	}

	private runScriptElement(
		scriptEl: VirtualElement,
		code: string,
		filename: string,
	): void {
		if (!this.doc || !this.realm || !this.domBridge) return;
		if (!isExecutableScriptType(scriptEl.getAttribute('type'))) return;
		const srcAttr = (scriptEl.getAttribute('src') ?? '').trim();
		if (!srcAttr && isRawJsonObjectPayload(code)) return;
		if (this.ssrDeadlineMs > 0 && Date.now() > this.ssrDeadlineMs) {
			this.ssrBudgetExceeded = true;
			this.onSsrBudgetExceeded?.();
			return;
		}
		const scriptKey = computeSsrScriptKey(
			srcAttr,
			srcAttr ? '' : code,
			this.url,
		);
		if (this.skipScriptKeys.has(scriptKey)) {
			const needsGlobalEnv =
				!srcAttr &&
				code.includes('GLOBAL_ENV') &&
				GLOBAL_ENV_ASSIGN_RE.test(code) &&
				!(this.realm.globalThis as Record<string, unknown>).GLOBAL_ENV;
			if (!needsGlobalEnv) {
				return;
			}
		}
		const docBaseUrl =
			this.doc.baseURI && this.doc.baseURI !== 'about:blank'
				? this.doc.baseURI
				: this.url;
		const scriptBaseUrl = srcAttr ? filename : docBaseUrl;
		const classicCode = code.includes('import')
			? rewriteClassicDynamicImports(
					code,
					`globalThis.__stompDynImport__(${JSON.stringify(scriptBaseUrl)})`,
				)
			: code;
		let execCode = classicCode;
		let usedLiftedCode = false;
		if (this.ssrSuspendMode) {
			try {
				installHeapSuspendRuntime(
					this.realm.globalThis as Record<string, unknown>,
					(c) => this.realm?.evaluate(`${c}\n;undefined;`),
				);
				const lifted = liftScopesForSuspend(classicCode, scriptKey);
				if (lifted.lifted) {
					execCode = lifted.code;
					usedLiftedCode = true;
				}
			} catch {
				// Fall back to original source when js2wasm.wasm is unavailable.
				execCode = classicCode;
			}
		}
		if (!this.initialLayoutSynced) {
			this.scriptsRanBeforeInitialLayout = true;
		}
		const execGen = ++this.currentScriptExecGen;
		this.currentScriptStack.push(scriptEl);
		this.domBridge.setCurrentScript(scriptEl);
		let shouldRetryAsModule = false;
		try {
			// Append trailing `;undefined;` on a new line so a script whose last
			// expression returns a DOM node/object does not trigger StompRealm's
			// TC39 ShadowRealm non-callable return value boundary check.
			this.realm.evaluate(`${execCode}\n;undefined;`);
			this.executedScriptKeys.add(scriptKey);
		} catch (err) {
			const message =
				err instanceof Error ? err.message : String(err ?? 'Script error');
			if (
				usedLiftedCode &&
				((err instanceof Error && err.name === 'SyntaxError') ||
					(message.length >= 10 && SYNTAX_ERR_RE.test(message)))
			) {
				try {
					this.realm.evaluate(`${classicCode}\n;undefined;`);
					this.executedScriptKeys.add(scriptKey);
				} catch (retryErr) {
					const retryMessage =
						retryErr instanceof Error
							? retryErr.message
							: String(retryErr ?? 'Script error');
					if (retryMessage.length >= 25 && TIMEOUT_RE.test(retryMessage)) {
						this.ssrBudgetExceeded = true;
						this.onSsrBudgetExceeded?.();
					} else if (
						retryMessage.length >= 23 &&
						ESM_ERR_RE.test(retryMessage) &&
						hasTopLevelEsmSyntax(code)
					) {
						shouldRetryAsModule = true;
					} else {
						this.reportGuestScriptError(retryErr, filename);
					}
				}
			} else if (message.length >= 25 && TIMEOUT_RE.test(message)) {
				this.ssrBudgetExceeded = true;
				this.onSsrBudgetExceeded?.();
			} else if (
				message.length >= 23 &&
				ESM_ERR_RE.test(message) &&
				hasTopLevelEsmSyntax(code)
			) {
				shouldRetryAsModule = true;
			} else {
				this.reportGuestScriptError(err, filename);
			}
		} finally {
			this.currentScriptStack.pop();
			const prev =
				this.currentScriptStack.length > 0
					? this.currentScriptStack[this.currentScriptStack.length - 1]
					: null;
			if (prev !== null) {
				this.domBridge?.setCurrentScript(prev);
			} else {
				// Keep currentScript set across the microtask checkpoint so
				// async module bootstraps (e.g. Turbopack registerChunk awaiting
				// already-loaded otherChunks) still observe the executing script.
				const bridge = this.domBridge;
				let hops = 12;
				const tick = (): void => {
					if (--hops > 0) {
						queueMicrotask(tick);
						return;
					}
					if (
						!this.disposed &&
						this.currentScriptExecGen === execGen &&
						this.currentScriptStack.length === 0
					) {
						bridge?.setCurrentScript(null);
					}
				};
				queueMicrotask(tick);
			}
		}
		if (shouldRetryAsModule) {
			void this.runModuleScriptElement(
				scriptEl,
				code,
				filename,
				this.loadGeneration,
			);
		}
	}

	private async fireDocumentReadyEvents(generation: number): Promise<void> {
		if (
			this.disposed ||
			generation !== this.loadGeneration ||
			!this.doc ||
			this.doc.isDisposed
		) {
			return;
		}
		const docRec = this.doc as unknown as Record<string, unknown>;
		if (!this.initialLayoutSynced) {
			this.scriptsRanBeforeInitialLayout = true;
		}
		docRec.readyState = 'interactive';
		docRec._ssrDomContentLoadedFired = true;
		if (!this.ssrDomContentLoadedFired) {
			const dclEvent = new VirtualEvent('DOMContentLoaded', {
				bubbles: true,
				cancelable: false,
			});
			this.doc.dispatchEvent(dclEvent);
			this.windowDispatchEvent?.(dclEvent);
		}

		// Wait for pending stylesheet subresources (bounded by RENDER_GATE_MAX_WAIT_MS)
		// before firing window.onload and LOAD_STATE { loading: false }.
		const pendingSheets = this.pendingBlockingSheetsPromise;
		if (pendingSheets) {
			await pendingSheets;
			if (
				this.disposed ||
				generation !== this.loadGeneration ||
				!this.doc ||
				this.doc.isDisposed
			) {
				return;
			}
		}

		docRec.readyState = 'complete';
		docRec._ssrLoadFired = true;
		if (!this.ssrLoadFired) {
			const loadEvent = new VirtualEvent('load', {
				bubbles: false,
				cancelable: false,
			});
			this.windowDispatchEvent?.(loadEvent);
		}
		this.emitPageMeta();
		this.flushMutations();
		if (!this.doc._vdomActiveElement) {
			const autofocusEl = this.doc.querySelector('[autofocus]');
			if (autofocusEl) {
				autofocusEl.focus();
			}
		}
		this.send(
			WIRE_OP.CUSTOM,
			{
				kind: 'LOAD_STATE',
				type: 'LOAD_STATE',
				tabId: this.tabId,
				loading: false,
			},
			'STOMP_LOAD_STATE',
		);
	}

	private isDynamicJsonpScriptUrl(url: string): boolean {
		if (
			url.length > 0 &&
			url.charCodeAt(0) !== 35 &&
			!url.includes('%') &&
			!JSONP_PATH_RE.test(url) &&
			!JSONP_QUERY_RE.test(url)
		) {
			return false;
		}
		try {
			const parsed = new URL(url, this.url);
			const pathLower = parsed.pathname.toLowerCase();
			if (
				pathLower.includes('/complete/s') ||
				pathLower.endsWith('/suggest') ||
				pathLower.includes('/autosuggest')
			) {
				return true;
			}
			for (const key of parsed.searchParams.keys()) {
				const k = key.toLowerCase();
				if (k === 'callback' || k === 'jsonp' || k === 'cb' || k === 'q') {
					return true;
				}
			}
		} catch {
			// Fall through.
		}
		return false;
	}

	private maybeExecuteDynamicScript(scriptEl: VirtualElement): void {
		if (this.disposed || !this.doc || !scriptEl.isConnected) return;
		if (this.executedScripts.has(scriptEl)) return;
		const typeAttr = scriptEl.getAttribute('type');

		if (isImportMapScriptType(typeAttr)) {
			if (hasNonWhitespace(scriptEl.textContent)) {
				this.parseImportMapElement(scriptEl);
			}
			return;
		}

		if (isModuleScriptType(typeAttr)) {
			const srcAttr = (scriptEl.getAttribute('src') ?? '').trim();
			if (!srcAttr && !hasNonWhitespace(scriptEl.textContent)) return;
			this.executedScripts.add(scriptEl);
			this.dynamicScripts.add(scriptEl);
			this.launchAsyncModuleScript(scriptEl, srcAttr, this.loadGeneration);
			return;
		}

		if (!isExecutableScriptType(typeAttr)) return;
		if (scriptEl.hasAttribute('nomodule')) return;

		const srcAttr = (scriptEl.getAttribute('src') ?? '').trim();
		const inlineCode = srcAttr ? '' : scriptEl.textContent;
		if (!srcAttr && !hasNonWhitespace(inlineCode)) return;

		this.executedScripts.add(scriptEl);
		this.dynamicScripts.add(scriptEl);
		const generation = this.loadGeneration;

		if (srcAttr) {
			const resolvedUrl = resolveUrlAgainst(srcAttr, this.url);
			const fetchPromise: Promise<PreloadedScriptResult> =
				this.isDynamicJsonpScriptUrl(resolvedUrl)
					? this.loadResource(resolvedUrl, { kind: 'script' }).then(
							(code) => ({ ok: true as const, code }),
							() => ({ ok: false as const }),
						)
					: this.preloadResource(resolvedUrl, 'script');
			const executeFetchedScript = (res: PreloadedScriptResult): void => {
				if (this.disposed || generation !== this.loadGeneration || !this.doc) {
					return;
				}
				if (!res.ok) {
					scriptEl.dispatchEvent(
						new VirtualEvent('error', { bubbles: false, cancelable: false }),
					);
					this.flushMutationsOrSheets();
					return;
				}
				const code = res.code;
				const currentType = scriptEl.getAttribute('type');
				if (isModuleScriptType(currentType)) {
					void this.runModuleScriptElement(
						scriptEl,
						code,
						resolvedUrl,
						generation,
					);
					return;
				}
				if (!isExecutableScriptType(currentType)) {
					return;
				}
				this.runScriptElement(scriptEl, code, resolvedUrl);
				this.releaseConsumedPreload(resolvedUrl, 'script');
				scriptEl.dispatchEvent(
					new VirtualEvent('load', { bubbles: false, cancelable: false }),
				);
				this.scheduleMutationFlush();
			};
			// HTML spec §4.12.1.1: dynamically created <script> elements with
			// `script.async = false` must execute in insertion order ("list of
			// scripts that will execute in order as soon as possible"), while
			// still fetching in parallel. Google Closure / Boq relies on this
			// for dependent chunk loading (e.g. accounts.google.com).
			const isOrdered =
				(scriptEl as VirtualElement & { async?: boolean }).async === false;
			if (isOrdered) {
				const entry = {
					generation,
					scriptEl,
					resolvedUrl,
					settled: false,
					result: null as PreloadedScriptResult | null,
					run: executeFetchedScript,
				};
				const drainOrdered = () => {
					while (
						this.orderedDynamicScriptsHead <
							this.orderedDynamicScripts.length &&
						this.orderedDynamicScripts[this.orderedDynamicScriptsHead]!.settled
					) {
						const head = this.orderedDynamicScripts[
							this.orderedDynamicScriptsHead++
						]! as typeof entry;
						if (
							this.orderedDynamicScriptsHead >=
							this.orderedDynamicScripts.length
						) {
							this.orderedDynamicScripts.length = 0;
							this.orderedDynamicScriptsHead = 0;
						} else if (
							this.orderedDynamicScriptsHead >= 64 &&
							this.orderedDynamicScriptsHead * 2 >=
								this.orderedDynamicScripts.length
						) {
							this.orderedDynamicScripts.splice(
								0,
								this.orderedDynamicScriptsHead,
							);
							this.orderedDynamicScriptsHead = 0;
						}
						if (head.result) {
							head.run(head.result);
						}
					}
				};
				this.orderedDynamicScripts.push(entry);
				void fetchPromise.then(
					(res) => {
						entry.settled = true;
						entry.result = res;
						drainOrdered();
					},
					() => {
						entry.settled = true;
						entry.result = null;
						drainOrdered();
					},
				);
				return;
			}
			void fetchPromise.then(executeFetchedScript, () => {
				// dynamic script fetch rejected
			});
			return;
		}

		this.runScriptElement(scriptEl, inlineCode, `${this.url}#dynamic-script`);
		this.flushMutations();
	}

	private maybeLoadStylesheetLink(
		linkEl: VirtualElement,
		generation: number,
	): Promise<void> | null {
		if (this.disposed || !this.doc || !this.styleEngine) return null;
		if (!isStylesheetLink(linkEl)) return null;
		const href = (linkEl.getAttribute('href') ?? '').trim();
		if (!href) return null;

		const resolvedUrl = resolveUrlAgainst(href, this.url);
		if (this.loadedLinkUrls.get(linkEl.nodeId) === resolvedUrl) return null;
		this.loadedLinkUrls.set(linkEl.nodeId, resolvedUrl);
		const isLightDom = linkEl.getRootNode() === this.doc;
		const rawMedia = linkEl.getAttribute('media');
		const dedupKey = rawMedia
			? `${resolvedUrl}\0${
					rawMedia === 'all' || rawMedia === 'screen' || rawMedia === 'print'
						? rawMedia
						: rawMedia.trim().toLowerCase()
				}`
			: resolvedUrl;
		if (isLightDom && this.loadedLinkKeys.has(dedupKey)) {
			// Webpack mini-css-extract-plugin awaits link onload even for deduped links.
			queueMicrotask(() => {
				if (this.disposed || generation !== this.loadGeneration) return;
				linkEl.dispatchEvent(
					new VirtualEvent('load', { bubbles: false, cancelable: false }),
				);
			});
			return null;
		}
		if (isLightDom) this.loadedLinkKeys.add(dedupKey);

		const rootNodeAtCall = linkEl.getRootNode();
		const isShadowSheetAtCall =
			rootNodeAtCall instanceof VirtualShadowRoot && rootNodeAtCall.nodeId > 0;
		// Reserve the sheetId synchronously in DOM order so async network
		// completion order never inverts stylesheet cascade precedence
		// (e.g. python.org mq.css vs style.css, docs.openssl.org extra.css vs palette.css).
		const reservedSheetId = isShadowSheetAtCall
			? -1
			: this.styleEngine.reserveStylesheet();
		const releaseReserved = () => {
			if (reservedSheetId > 0 && this.styleEngine) {
				this.styleEngine.removeStylesheet(reservedSheetId);
			}
		};

		return this.preloadResource(resolvedUrl, 'stylesheet', 'normal', true).then(
			async (res) => {
				if (
					this.disposed ||
					generation !== this.loadGeneration ||
					!this.styleEngine ||
					!this.mutationRing
				) {
					releaseReserved();
					return;
				}
				if (!res.ok) {
					releaseReserved();
					linkEl.dispatchEvent(
						new VirtualEvent('error', { bubbles: false, cancelable: false }),
					);
					return;
				}
				const rawCssText = res.code;
				if (!hasNonWhitespace(rawCssText)) {
					releaseReserved();
					linkEl.dispatchEvent(
						new VirtualEvent('load', { bubbles: false, cancelable: false }),
					);
					return;
				}
				const mediaAttr = linkEl.getAttribute('media') ?? '';
				const emitSheet = (
					cssInput: string,
					existingSheetId?: number,
				): number => {
					const cssText = wrapCssWithMedia(cssInput, mediaAttr);
					const rootNode = linkEl.getRootNode();
					const isShadowSheet =
						rootNode instanceof VirtualShadowRoot && rootNode.nodeId > 0;
					let sheetId: number;
					let srPrefix = '';
					if (isShadowSheet) {
						// ShadowRoot stylesheets must not pollute light-DOM styleEngine.
						if (existingSheetId === undefined) releaseReserved();
						sheetId = existingSheetId ?? this.nextShadowSheetId++;
						this.ensureShadowRootEmitted(rootNode);
						srPrefix = `/*@vdom-sr:${rootNode.nodeId}*/\n`;
					} else if (existingSheetId !== undefined && existingSheetId > 0) {
						sheetId = this.styleEngine!.updateStylesheet(
							existingSheetId,
							cssText,
							{
								baseUrl: resolvedUrl,
								namespaceCustomProps: true,
								scopeViewportUnits: true,
							},
						).sheetId;
					} else if (reservedSheetId > 0) {
						sheetId = this.styleEngine!.updateStylesheet(
							reservedSheetId,
							cssText,
							{
								baseUrl: resolvedUrl,
								namespaceCustomProps: true,
								scopeViewportUnits: true,
							},
						).sheetId;
					} else {
						sheetId = this.styleEngine!.addStylesheet(cssText, {
							baseUrl: resolvedUrl,
							namespaceCustomProps: true,
							scopeViewportUnits: true,
						}).sheetId;
					}
					this.styleSheetIds.set(linkEl.nodeId, sheetId);
					const safeBase = safeCssBaseCommentUrl(resolvedUrl);
					this.pushMutation({
						op: MUTATION_OP.SET_SHEET,
						sheetId,
						cssText: `${srPrefix}/*@vdom-base:${safeBase}*/\n${cssText}`,
					});
					this.scheduleMutationFlush();
					return sheetId;
				};
				const prevSheetId = this.styleSheetIds.get(linkEl.nodeId);
				if (prevSheetId !== undefined) {
					if (prevSheetId < 0x40000000) {
						this.styleEngine.removeStylesheet(prevSheetId);
					}
					this.pushMutation({
						op: MUTATION_OP.SET_SHEET,
						sheetId: prevSheetId,
						cssText: '',
					});
				}
				const initialSheetId = emitSheet(rawCssText);
				this.releaseConsumedPreload(resolvedUrl, 'stylesheet');
				linkEl.dispatchEvent(
					new VirtualEvent('load', { bubbles: false, cancelable: false }),
				);
				// Resolve @import rules asynchronously after emitting the base sheet so
				// slow or blocked @import targets (e.g. Typekit) never leave a page unstyled.
				if (rawCssText.includes('@import')) {
					void this.resolveCssImports(
						rawCssText,
						resolvedUrl,
						generation,
						new Set([resolvedUrl]),
						0,
					).then((importedCss) => {
						if (
							this.disposed ||
							generation !== this.loadGeneration ||
							!this.styleEngine ||
							!this.mutationRing ||
							importedCss === rawCssText ||
							this.styleSheetIds.get(linkEl.nodeId) !== initialSheetId
						) {
							return;
						}
						emitSheet(importedCss, initialSheetId);
					});
				}
			},
			() => {
				releaseReserved();
				if (this.disposed || generation !== this.loadGeneration) return;
				linkEl.dispatchEvent(
					new VirtualEvent('error', { bubbles: false, cancelable: false }),
				);
			},
		);
	}

	private handleEval(msg: VdomWorkerEvalMessage, seq: number): void {
		if (!this.initialized || !this.realm) {
			this.send(
				WIRE_OP.EVAL_RESULT,
				{
					tabId: this.tabId,
					requestId: msg.requestId,
					ok: false,
					error: 'VdomWorkerRuntime is not initialized',
				},
				'STOMP_EVAL_RESULT',
				{ seq },
			);
			return;
		}

		try {
			const rawResult = this.realm.evaluate(msg.code);
			this.flushMutations();
			const safeValue = sanitizeEvalResult(rawResult);
			this.send(
				WIRE_OP.EVAL_RESULT,
				{
					tabId: this.tabId,
					requestId: msg.requestId,
					ok: true,
					value: safeValue,
				},
				'STOMP_EVAL_RESULT',
				{ seq },
			);
		} catch (err) {
			this.flushMutations();
			const message =
				err instanceof Error ? err.message : String(err ?? 'Evaluation error');
			this.send(
				WIRE_OP.EVAL_RESULT,
				{
					tabId: this.tabId,
					requestId: msg.requestId,
					ok: false,
					error: message,
				},
				'STOMP_EVAL_RESULT',
				{ seq },
			);
		}
	}

	private submitFormElement(
		form: VirtualElement,
		submitter?: VirtualElement | null,
	): void {
		const rawAction = (
			(submitter?.hasAttribute('formaction')
				? submitter.getAttribute('formaction')
				: form.getAttribute('action')) ?? ''
		).trim();
		const rawMethod =
			submitter?.getAttribute('formmethod') ||
			form.getAttribute('method') ||
			'GET';
		let ms = 0;
		let me = rawMethod.length;
		while (ms < me && rawMethod.charCodeAt(ms) <= 32) ms++;
		while (me > ms && rawMethod.charCodeAt(me - 1) <= 32) me--;
		if (
			me - ms === 6 &&
			(rawMethod.charCodeAt(ms) | 32) === 100 &&
			(rawMethod.charCodeAt(ms + 1) | 32) === 105 &&
			(rawMethod.charCodeAt(ms + 2) | 32) === 97 &&
			(rawMethod.charCodeAt(ms + 3) | 32) === 108 &&
			(rawMethod.charCodeAt(ms + 4) | 32) === 111 &&
			(rawMethod.charCodeAt(ms + 5) | 32) === 103
		) {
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
		const method =
			ms < me ? rawMethod.slice(ms, me).toUpperCase() || 'GET' : 'GET';
		const targetAttr = (
			submitter?.getAttribute('formtarget') ??
			form.getAttribute('target') ??
			''
		).trim();
		if (rawAction && isJavascriptUrl(rawAction)) {
			const targetLower = targetAttr.toLowerCase();
			if (!targetLower || targetLower === '_self') {
				const jsCode = decodeJavascriptUrlBody(rawAction);
				if (jsCode.trim()) {
					try {
						this.realm?.evaluate(`${jsCode}\n;undefined;`);
					} catch (err) {
						this.reportGuestScriptError(err, rawAction);
					}
				}
			}
			return;
		}
		let targetUrl = rawAction
			? resolveUrlAgainst(rawAction, this.url)
			: this.url;

		const params = collectFormParams(form, submitter);
		let body: string | undefined;
		let contentType: string | undefined;
		if (method === 'GET') {
			const qs = params.toString();
			if (qs) {
				try {
					const parsed = new URL(targetUrl);
					parsed.search = qs ? `?${qs}` : '';
					targetUrl = parsed.href;
				} catch {
					targetUrl = `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}${qs}`;
				}
			}
		} else if (method === 'POST') {
			body = params.toString();
			contentType =
				(
					submitter?.getAttribute('formenctype') ||
					form.getAttribute('enctype') ||
					''
				).trim() || 'application/x-www-form-urlencoded';
		}

		const targetLower = targetAttr.toLowerCase();
		if (
			targetAttr &&
			targetLower !== '_self' &&
			targetLower !== '_top' &&
			targetLower !== '_parent' &&
			targetLower !== '_blank' &&
			this.doc
		) {
			const frames = this.doc.getElementsByTagName('iframe');
			let namedIframe: VirtualElement | null = null;
			for (let i = 0; i < frames.length; i++) {
				if (frames[i].getAttribute('name') === targetAttr) {
					namedIframe = frames[i];
					break;
				}
			}
			if (namedIframe) {
				if (method === 'GET' && !body) {
					namedIframe.setAttribute('src', targetUrl);
					this.flushMutationsOrSheets();
					return;
				}
				this.flushMutations();
				const iframeNavInfo: Parameters<VdomWorkerRuntime['emitNavigate']>[1] =
					{
						method,
						target: targetAttr,
						targetNodeId: namedIframe.nodeId,
					};
				if (body !== undefined) iframeNavInfo.body = body;
				if (contentType !== undefined) iframeNavInfo.contentType = contentType;
				this.emitNavigate(targetUrl, iframeNavInfo);
				return;
			}
		}

		const navInfo: Parameters<VdomWorkerRuntime['emitNavigate']>[1] = {
			method,
		};
		if (body !== undefined) navInfo.body = body;
		if (contentType !== undefined) navInfo.contentType = contentType;
		if (targetAttr) navInfo.target = targetAttr;
		this.emitNavigate(targetUrl, navInfo);
	}

	private wireDocumentHostHooks(doc: VirtualDocument): void {
		setDocumentPopoverHook(doc, (el, open) => {
			if (this.disposed || el.nodeId <= 0) return;
			this.flushMutations();
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'popover_cmd',
					type: 'popover_cmd',
					tabId: this.tabId,
					nodeId: el.nodeId,
					open,
				},
				'STOMP_POPOVER_CMD',
			);
		});
		setDocumentDialogModalHook(doc, (dialog, modal) => {
			if (this.disposed || dialog.nodeId <= 0) return;
			this.flushMutations();
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'dialog_modal',
					type: 'dialog_modal',
					tabId: this.tabId,
					nodeId: dialog.nodeId,
					modal,
				},
				'STOMP_DIALOG_MODAL',
			);
		});
		setDocumentReconnectHooks(doc, {
			onMediaReconnect: (el) => {
				if (this.disposed) return;
				reemitMediaHostState(el);
			},
			onObserveReconnect: (el) => {
				if (this.disposed || el.nodeId <= 0) return;
				if (!this.domBridge?.isLayoutObserved?.(el.nodeId)) return;
				this.send(
					WIRE_OP.CUSTOM,
					{
						kind: 'OBSERVE_LAYOUT',
						type: 'OBSERVE_LAYOUT',
						nodeId: el.nodeId,
					},
					'OBSERVE_LAYOUT',
				);
			},
			onShadowSheetReconnect: (sr) => {
				if (this.disposed || sr.nodeId <= 0) return;
				const srSheets = sr.adoptedStyleSheets;
				if (!Array.isArray(srSheets) || srSheets.length === 0) return;
				const activeTargets = this.collectAllAdoptedSheetTargets();
				for (const sheet of srSheets) {
					if (!sheet || typeof sheet !== 'object') continue;
					const prev = this.adoptedSheetBindings.get(sheet)?.get(sr.nodeId);
					if (prev) {
						this.pushMutation({
							op: MUTATION_OP.SET_SHEET,
							sheetId: prev.sheetId,
							cssText: `/*@vdom-sr:${sr.nodeId}*/\n${prev.css}`,
						});
					} else {
						const sheetTargets =
							activeTargets.get(sheet) ?? new Set([sr.nodeId]);
						this.syncAdoptedSheetForTargets(sheet, sheetTargets);
					}
				}
				this.scheduleMutationFlush();
			},
		});
	}

	private handleLayoutSync(data: Record<string, unknown>): void {
		if (!this.initialized || !this.geometryCache) return;
		const rawEntries = Array.isArray(data)
			? data
			: Array.isArray(data.entries)
				? data.entries
				: [];
		const docElId = this.doc?.documentElement?.nodeId;
		let hasMeasuredNonZero = false;
		for (let i = 0; i < rawEntries.length; i++) {
			const item = rawEntries[i] as Record<string, unknown> | null;
			if (!item || typeof item !== 'object') continue;
			const nodeId = Number(item.nodeId);
			if (!Number.isFinite(nodeId) || nodeId < 0) continue;
			const finiteOrZero = (v: unknown): number => {
				const n = Number(v);
				return Number.isFinite(n) ? n : 0;
			};
			const width = finiteOrZero(item.width);
			const height = finiteOrZero(item.height);
			if (width > 0 || height > 0) {
				hasMeasuredNonZero = true;
			}
			const scrollTop = finiteOrZero(item.scrollTop);
			const scrollLeft = finiteOrZero(item.scrollLeft);
			this.geometryCache.writeGeometry(nodeId, {
				x: finiteOrZero(item.x),
				y: finiteOrZero(item.y),
				width,
				height,
				scrollTop,
				scrollLeft,
			});
			const hasExtended =
				item.offsetTop !== undefined ||
				item.offsetLeft !== undefined ||
				item.offsetParentNodeId !== undefined ||
				item.scrollWidth !== undefined ||
				item.scrollHeight !== undefined ||
				item.clientWidth !== undefined ||
				item.clientHeight !== undefined;
			if (hasExtended) {
				this.hostExtendedLayout.set(nodeId, {
					offsetTop:
						typeof item.offsetTop === 'number' ? item.offsetTop : undefined,
					offsetLeft:
						typeof item.offsetLeft === 'number' ? item.offsetLeft : undefined,
					offsetParentNodeId:
						item.offsetParentNodeId === null ||
						typeof item.offsetParentNodeId === 'number'
							? item.offsetParentNodeId
							: undefined,
					scrollWidth:
						typeof item.scrollWidth === 'number' ? item.scrollWidth : undefined,
					scrollHeight:
						typeof item.scrollHeight === 'number'
							? item.scrollHeight
							: undefined,
					clientWidth:
						typeof item.clientWidth === 'number' ? item.clientWidth : undefined,
					clientHeight:
						typeof item.clientHeight === 'number'
							? item.clientHeight
							: undefined,
				});
			}
			this.doc?._onHostLayoutSync(nodeId);
			if (docElId !== undefined && nodeId === docElId) {
				this.domBridge?.setScroll?.(scrollLeft, scrollTop);
				if (!this.hasAuthoritativeViewport && width > 0 && height > 0) {
					const rw = Math.round(width);
					const rh = Math.round(height);
					this.lastViewportWidth = rw;
					this.lastViewportHeight = rh;
					this.domBridge?.setViewport(rw, rh);
				}
			}
		}
		if (rawEntries.length > 0) {
			this.domBridge?.notifyLayoutChanged?.();
		}
		if (hasMeasuredNonZero && !this.initialLayoutSynced) {
			this.initialLayoutSynced = true;
			if (this.scriptsRanBeforeInitialLayout && this.windowDispatchEvent) {
				const gen = this.loadGeneration;
				queueMicrotask(() => {
					if (
						this.disposed ||
						gen !== this.loadGeneration ||
						!this.windowDispatchEvent
					) {
						return;
					}
					try {
						this.windowDispatchEvent(
							new VirtualEvent('resize', {
								bubbles: false,
								cancelable: false,
							}),
						);
					} catch {
						// Ignore guest resize listener errors.
					}
					this.flushMutationsOrSheets();
				});
			}
		}
	}

	private handleEvent(msg: VdomWorkerEventMessage): void {
		if (!this.initialized || !this.doc || this.doc.isDisposed) return;

		const ev: (ForwardedViewportEvent & Record<string, unknown>) | null =
			msg.event
				? msg.event
				: typeof msg.nodeId === 'number' && typeof msg.eventType === 'string'
					? {
							type: msg.eventType,
							nodeId: msg.nodeId,
							bubbles: msg.bubbles ?? true,
							cancelable: msg.cancelable ?? true,
							composed: msg.composed,
							value: msg.value,
							checked: msg.checked,
							key: msg.key,
							code: msg.code,
							keyCode: msg.keyCode,
							charCode: msg.charCode,
							button: msg.button,
							buttons: msg.buttons,
							clientX: msg.clientX,
							clientY: msg.clientY,
							screenX: msg.screenX,
							screenY: msg.screenY,
							pageX: msg.pageX,
							pageY: msg.pageY,
							offsetX: (msg as { offsetX?: number }).offsetX,
							offsetY: (msg as { offsetY?: number }).offsetY,
							ctrlKey: msg.ctrlKey,
							shiftKey: msg.shiftKey,
							altKey: msg.altKey,
							metaKey: msg.metaKey,
							repeat: msg.repeat,
							data: msg.data,
							inputType: msg.inputType,
							deltaX: msg.deltaX,
							deltaY: msg.deltaY,
							deltaZ: msg.deltaZ,
							deltaMode: msg.deltaMode,
							which: msg.which,
							detail: msg.detail,
							movementX: msg.movementX,
							movementY: msg.movementY,
							pointerId: (msg as { pointerId?: number }).pointerId,
							pointerType: (msg as { pointerType?: string }).pointerType,
							pressure: (msg as { pressure?: number }).pressure,
							width: (msg as { width?: number }).width,
							height: (msg as { height?: number }).height,
							isPrimary: (msg as { isPrimary?: boolean }).isPrimary,
							tiltX: (msg as { tiltX?: number }).tiltX,
							tiltY: (msg as { tiltY?: number }).tiltY,
							twist: (msg as { twist?: number }).twist,
							pointerLockNodeId: msg.pointerLockNodeId,
							fullscreenNodeId: msg.fullscreenNodeId,
							relatedTargetNodeId: (msg as { relatedTargetNodeId?: number })
								.relatedTargetNodeId,
							selectionStart: (msg as { selectionStart?: number })
								.selectionStart,
							selectionEnd: (msg as { selectionEnd?: number }).selectionEnd,
							scrollTop: (msg as { scrollTop?: number }).scrollTop,
							scrollLeft: (msg as { scrollLeft?: number }).scrollLeft,
						}
					: null;

		if (!ev || !ev.type) return;

		if (
			ev.type === 'pointerlockchange' ||
			ev.type === 'pointerlockerror' ||
			ev.type === 'fullscreenchange' ||
			ev.type === 'fullscreenerror' ||
			ev.type === 'visibilitychange' ||
			ev.type === 'windowfocus' ||
			ev.type === 'windowblur'
		) {
			if (this.domBridge?.handleForwardedEvent?.(ev)) {
				this.flushMutations();
			}
			return;
		}

		if (ev.nodeId < 0) return;

		if (ev.type === 'scroll' && ev.nodeId === 0) {
			const scrollTop =
				typeof ev.scrollTop === 'number' && Number.isFinite(ev.scrollTop)
					? ev.scrollTop
					: undefined;
			const scrollLeft =
				typeof ev.scrollLeft === 'number' && Number.isFinite(ev.scrollLeft)
					? ev.scrollLeft
					: undefined;
			if (scrollTop !== undefined || scrollLeft !== undefined) {
				const docElId = this.doc.documentElement?.nodeId;
				const prev =
					this.geometryCache && docElId !== undefined
						? this.geometryCache.readGeometry(docElId)
						: null;
				const nextScrollTop = scrollTop ?? prev?.scrollTop ?? 0;
				const nextScrollLeft = scrollLeft ?? prev?.scrollLeft ?? 0;
				if (this.geometryCache && docElId !== undefined) {
					this.geometryCache.writeGeometry(docElId, {
						x: prev?.x ?? 0,
						y: prev?.y ?? 0,
						width:
							prev?.width ??
							(this.lastViewportWidth > 0 ? this.lastViewportWidth : 1280),
						height:
							prev?.height ??
							(this.lastViewportHeight > 0 ? this.lastViewportHeight : 720),
						scrollTop: nextScrollTop,
						scrollLeft: nextScrollLeft,
					});
				}
				this.doc.documentElement?._syncHostScroll(
					nextScrollLeft,
					nextScrollTop,
				);
				this.doc.body?._syncHostScroll(nextScrollLeft, nextScrollTop);
				this.domBridge?.setScroll?.(nextScrollLeft, nextScrollTop);
			}
			const scrollEv = new VirtualEvent('scroll', {
				bubbles: false,
				cancelable: false,
			});
			markVirtualEventTrusted(scrollEv);
			try {
				this.doc.dispatchEvent(scrollEv);
			} catch {
				// Ignore document scroll listener errors.
			}
			try {
				this.windowDispatchEvent?.(scrollEv);
			} catch {
				// Ignore window scroll listener errors.
			}
			const winObj = this.windowObject as {
				visualViewport?: {
					dispatchEvent?: (e: VirtualEvent) => boolean;
				};
			} | null;
			const vv = winObj?.visualViewport;
			if (vv && typeof vv.dispatchEvent === 'function') {
				try {
					vv.dispatchEvent(
						new VirtualEvent('scroll', { bubbles: false, cancelable: false }),
					);
				} catch {
					// Ignore visualViewport scroll listener errors.
				}
			}
			this.domBridge?.notifyLayoutChanged?.();
			this.flushMutations();
			return;
		}

		const isPointerLockInput =
			this.doc._pointerLockElement !== null &&
			(ev.type === 'mousemove' ||
				ev.type === 'pointermove' ||
				ev.type === 'pointerrawupdate' ||
				ev.type === 'mousedown' ||
				ev.type === 'mouseup' ||
				ev.type === 'wheel');
		const target = isPointerLockInput
			? (this.doc._pointerLockElement ??
				(ev.nodeId > 0 ? this.doc.getNodeById(ev.nodeId) : null) ??
				this.doc.body ??
				this.doc)
			: (this.doc.getNodeById(ev.nodeId) ??
				(ev.nodeId === 0 ? (this.doc.body ?? this.doc) : null));
		if (!target) return;

		if (target instanceof VirtualElement) {
			if (ev.type === 'scroll') {
				const evScrollTop =
					typeof ev.scrollTop === 'number' && Number.isFinite(ev.scrollTop)
						? ev.scrollTop
						: undefined;
				const evScrollLeft =
					typeof ev.scrollLeft === 'number' && Number.isFinite(ev.scrollLeft)
						? ev.scrollLeft
						: undefined;
				if (evScrollTop !== undefined || evScrollLeft !== undefined) {
					const prev = this.geometryCache?.readGeometry(target.nodeId) ?? null;
					const nextScrollTop =
						evScrollTop ?? prev?.scrollTop ?? target.scrollTop;
					const nextScrollLeft =
						evScrollLeft ?? prev?.scrollLeft ?? target.scrollLeft;
					if (this.geometryCache) {
						this.geometryCache.writeGeometry(target.nodeId, {
							x: prev?.x ?? 0,
							y: prev?.y ?? 0,
							width: prev?.width ?? 0,
							height: prev?.height ?? 0,
							scrollTop: nextScrollTop,
							scrollLeft: nextScrollLeft,
						});
					}
					target._syncHostScroll(nextScrollLeft, nextScrollTop);
					if (target === this.doc.documentElement || target === this.doc.body) {
						if (target === this.doc.documentElement) {
							this.doc.body?._syncHostScroll(nextScrollLeft, nextScrollTop);
						} else {
							this.doc.documentElement?._syncHostScroll(
								nextScrollLeft,
								nextScrollTop,
							);
						}
						this.domBridge?.setScroll?.(nextScrollLeft, nextScrollTop);
					}
				}
				this.domBridge?.notifyLayoutChanged?.();
			}
			if (ev.value !== undefined) {
				target._syncValueFromHost(ev.value);
			}
			const selTarget = target as unknown as {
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
			if (ev.checked !== undefined) {
				target._syncCheckedFromHost(Boolean(ev.checked));
			}
			if (ev.type === 'focus' || ev.type === 'focusin') {
				this.doc._setActiveElement(target);
			} else if (
				(ev.type === 'blur' || ev.type === 'focusout') &&
				this.doc._vdomActiveElement === target
			) {
				this.doc._setActiveElement(null);
			}
		}

		const guestView = this.windowObject ?? null;
		const relatedTargetNodeId =
			typeof ev.relatedTargetNodeId === 'number' && ev.relatedTargetNodeId > 0
				? ev.relatedTargetNodeId
				: null;
		const relatedTargetNode =
			relatedTargetNodeId !== null
				? (this.doc.getNodeById(relatedTargetNodeId) ?? null)
				: null;
		const vEvent = buildTrustedDomEvent(ev, guestView, relatedTargetNode);

		target.dispatchEvent(vEvent);

		if (
			ev.type === 'mouseover' ||
			ev.type === 'mouseout' ||
			ev.type === 'pointerover' ||
			ev.type === 'pointerout'
		) {
			const isOver = ev.type === 'mouseover' || ev.type === 'pointerover';
			const derivedType =
				ev.type === 'mouseover'
					? 'mouseenter'
					: ev.type === 'mouseout'
						? 'mouseleave'
						: ev.type === 'pointerover'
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
				target instanceof VirtualElement
					? target
					: target instanceof VirtualNode
						? target.parentNode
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
			const derivedSpec: ForwardedViewportEvent & Record<string, unknown> = {
				...ev,
				type: derivedType,
				bubbles: false,
				cancelable: false,
			};
			for (let i = 0; i < chain.length; i++) {
				const derivedEv = buildTrustedDomEvent(
					derivedSpec,
					guestView,
					relatedTargetNode,
				);
				chain[i].dispatchEvent(derivedEv);
			}
		}

		if (ev.type === 'selectionchange' && target !== this.doc) {
			const docSelEvent = markVirtualEventTrusted(
				new VirtualEvent('selectionchange', {
					bubbles: false,
					cancelable: false,
					composed: false,
				}),
			);
			this.doc.dispatchEvent(docSelEvent);
		}

		if (!vEvent.defaultPrevented && target instanceof VirtualElement) {
			if (ev.type === 'auxclick') {
				if (ev.button === 1) {
					const anchor = findClosestAnchorWithHref(target);
					if (anchor) {
						const href = (anchor.getAttribute('href') ?? '').trim();
						if (href && !startsWithJavascriptScheme(href)) {
							const resolved = resolveUrlAgainst(href, this.url);
							this.emitNavigate(resolved, {
								method: 'GET',
								target: '_blank',
							});
						}
					}
				}
			} else if (ev.type === 'click') {
				const anchor = findClosestAnchorWithHref(target);
				if (anchor) {
					const href = (anchor.getAttribute('href') ?? '').trim();
					if (href) {
						if (isJavascriptUrl(href)) {
							const jsCode = decodeJavascriptUrlBody(href);
							if (jsCode.trim()) {
								try {
									this.realm?.evaluate(`${jsCode}\n;undefined;`);
								} catch (err) {
									this.reportGuestScriptError(err, href);
								}
							}
						} else {
							const resolved = resolveUrlAgainst(href, this.url);
							const targetAttr = (anchor.getAttribute('target') ?? '').trim();
							const openInNewTab =
								Boolean(ev.ctrlKey || ev.metaKey) ||
								(targetAttr.length === 6 &&
									targetAttr.charCodeAt(0) === 95 &&
									(targetAttr.charCodeAt(1) | 32) === 98 &&
									(targetAttr.charCodeAt(2) | 32) === 108 &&
									(targetAttr.charCodeAt(3) | 32) === 97 &&
									(targetAttr.charCodeAt(4) | 32) === 110 &&
									(targetAttr.charCodeAt(5) | 32) === 107);
							if (openInNewTab) {
								this.emitNavigate(resolved, {
									method: 'GET',
									target: '_blank',
								});
							} else if (
								(!targetAttr ||
									(targetAttr.length === 5 &&
										targetAttr.charCodeAt(0) === 95 &&
										(targetAttr.charCodeAt(1) | 32) === 115 &&
										(targetAttr.charCodeAt(2) | 32) === 101 &&
										(targetAttr.charCodeAt(3) | 32) === 108 &&
										(targetAttr.charCodeAt(4) | 32) === 102)) &&
								isSameDocumentHashLink(href, resolved, this.url)
							) {
								const winLoc = (
									this.windowObject as { location?: { hash: string } } | null
								)?.location;
								if (winLoc) {
									let nextHash: string;
									const resHashIdx = resolved.indexOf('#');
									if (resHashIdx === -1) {
										nextHash = '';
									} else if (resHashIdx + 1 === resolved.length) {
										nextHash = '';
									} else {
										let asciiSafe = true;
										for (let i = resHashIdx + 1; i < resolved.length; i++) {
											const c = resolved.charCodeAt(i);
											if (
												c <= 32 ||
												c >= 127 ||
												c === 34 ||
												c === 60 ||
												c === 62 ||
												c === 96
											) {
												asciiSafe = false;
												break;
											}
										}
										if (asciiSafe) {
											nextHash = resolved.slice(resHashIdx);
										} else {
											try {
												nextHash = new URL(resolved).hash;
											} catch {
												const hashIdx = href.indexOf('#');
												nextHash = hashIdx >= 0 ? href.slice(hashIdx) : '';
											}
										}
									}
									winLoc.hash = nextHash;
								}
							} else {
								const navInit: { method: string; target?: string } = {
									method: 'GET',
								};
								if (targetAttr) navInit.target = targetAttr;
								this.emitNavigate(resolved, navInit);
							}
						}
					}
				} else {
					const submitControl = findSubmitControl(target);
					if (submitControl) {
						const form = findFormOwnerForControl(submitControl, this.doc);
						if (form) {
							const submitEvent = markVirtualEventTrusted(
								new VirtualSubmitEvent('submit', {
									bubbles: true,
									cancelable: true,
									composed: true,
									submitter: submitControl,
								}),
							);
							form.dispatchEvent(submitEvent);
							if (!submitEvent.defaultPrevented) {
								this.submitFormElement(form, submitControl);
							}
						}
					}
				}
			} else if (ev.type === 'keydown') {
				const isEnter =
					(ev.key === 'Enter' ||
						ev.code === 'Enter' ||
						ev.code === 'NumpadEnter' ||
						ev.keyCode === 13 ||
						ev.which === 13 ||
						(vEvent instanceof VirtualKeyboardEvent &&
							(vEvent.keyCode === 13 || vEvent.which === 13))) &&
					!ev.shiftKey;
				if (isEnter && target.localName === 'input') {
					const inputType = (target.getAttribute('type') ?? 'text')
						.trim()
						.toLowerCase();
					if (
						inputType !== 'button' &&
						inputType !== 'reset' &&
						inputType !== 'checkbox' &&
						inputType !== 'radio' &&
						inputType !== 'file' &&
						inputType !== 'hidden'
					) {
						const form = findFormOwnerForControl(target, this.doc);
						if (form) {
							let defaultSubmitter: VirtualElement | null = null;
							for (const ctrl of form.elements) {
								if (ctrl.hasAttribute('disabled')) continue;
								if (ctrl.localName === 'button') {
									const bt = (
										ctrl.getAttribute('type') ?? 'submit'
									).toLowerCase();
									if (bt === 'submit') {
										defaultSubmitter = ctrl;
										break;
									}
								} else if (ctrl.localName === 'input') {
									const it = (
										ctrl.getAttribute('type') ?? 'text'
									).toLowerCase();
									if (it === 'submit' || it === 'image') {
										defaultSubmitter = ctrl;
										break;
									}
								}
							}
							const formWithSubmit = form as unknown as {
								_requestSubmit?: (
									sub?: VirtualElement | null,
									trusted?: boolean,
								) => void;
								requestSubmit?: (sub?: VirtualElement | null) => void;
							};
							if (typeof formWithSubmit._requestSubmit === 'function') {
								try {
									formWithSubmit._requestSubmit(defaultSubmitter, true);
								} catch {
									const submitEvent = markVirtualEventTrusted(
										new VirtualSubmitEvent('submit', {
											bubbles: true,
											cancelable: true,
											composed: true,
											submitter: defaultSubmitter,
										}),
									);
									form.dispatchEvent(submitEvent);
									if (!submitEvent.defaultPrevented) {
										this.submitFormElement(form, defaultSubmitter);
									}
								}
							} else {
								const submitEvent = markVirtualEventTrusted(
									new VirtualSubmitEvent('submit', {
										bubbles: true,
										cancelable: true,
										composed: true,
										submitter: defaultSubmitter,
									}),
								);
								form.dispatchEvent(submitEvent);
								if (!submitEvent.defaultPrevented) {
									this.submitFormElement(form, defaultSubmitter);
								}
							}
						}
					}
				} else if (isEnter && isSearchTextArea(target)) {
					const form = findFormOwnerForControl(target, this.doc);
					if (form) {
						const submitEvent = markVirtualEventTrusted(
							new VirtualSubmitEvent('submit', {
								bubbles: true,
								cancelable: true,
								composed: true,
							}),
						);
						form.dispatchEvent(submitEvent);
						if (!submitEvent.defaultPrevented) {
							this.submitFormElement(form);
						}
					}
				}
			} else if (ev.type === 'submit') {
				const form = findClosestElement(target, 'form');
				if (form) {
					this.submitFormElement(form);
				}
			}
		}

		this.flushMutations();
	}

	private handlePortConnect(
		msg: VdomWorkerPortConnectMessage,
		ports?: readonly MessagePortLike[],
	): void {
		const port = msg.port ?? ports?.[0];
		if (!port) return;

		const peerId = msg.peerId ?? `peer-${this.nextPeerId++}`;
		const peerOrigin = msg.peerOrigin ?? msg.targetOrigin;

		const existing = this.peerPorts.get(peerId);
		if (existing && existing.port !== port) {
			existing.port.onmessage = null;
			existing.port.close?.();
		}

		const entry: PeerPortEntry = { peerId, peerOrigin, port };
		this.peerPorts.set(peerId, entry);

		port.onmessage = (ev: { data: unknown }) => {
			if (this.disposed || !this.doc || this.doc.isDisposed) return;

			let payload: Partial<VdomPeerPayload> | null;
			if (isWireFrame(ev.data)) {
				try {
					const frame = decodeWireFrame<Partial<VdomPeerPayload>>(ev.data);
					if (frame.opcode !== WIRE_OP.POST_MESSAGE) return;
					payload = frame.payload;
				} catch {
					return;
				}
			} else {
				const rawObj = ev.data as Partial<VdomPeerPayload> | null;
				if (!rawObj || rawObj.type !== 'STOMP_PEER_MSG') return;
				payload = rawObj;
			}

			if (!payload) return;
			this.deliverPeerPayload(payload, peerId, entry.peerOrigin);
		};

		port.start?.();
	}

	private deliverPeerPayload(
		payload: Partial<VdomPeerPayload>,
		peerId: string,
		expectedPeerOrigin?: string,
	): void {
		if (this.disposed || !this.doc || this.doc.isDisposed) return;

		const sourceOrigin =
			typeof payload.sourceOrigin === 'string' ? payload.sourceOrigin : 'null';
		const targetOrigin =
			typeof payload.targetOrigin === 'string' ? payload.targetOrigin : '*';

		// Enforce virtual targetOrigin and expected peerOrigin checks.
		if (targetOrigin !== '*' && targetOrigin !== this.origin) {
			return;
		}
		if (expectedPeerOrigin && sourceOrigin !== expectedPeerOrigin) {
			return;
		}

		const messageEvent = new VirtualCustomEvent('message', {
			bubbles: false,
			cancelable: false,
			detail: {
				data: payload.data,
				origin: sourceOrigin,
				sourceTabId: payload.sourceTabId ?? '',
				peerId,
			},
		});
		(messageEvent as unknown as Record<string, unknown>).data = payload.data;
		(messageEvent as unknown as Record<string, unknown>).origin = sourceOrigin;
		this.domBridge?.dispatchMessage(payload.data, sourceOrigin);
		this.doc.dispatchEvent(messageEvent);
		this.flushMutations();
	}

	postToPeer(peerId: string, data: unknown, targetOrigin = '*'): boolean {
		if (this.disposed) return false;
		const entry = this.peerPorts.get(peerId);
		if (!entry) return false;
		if (
			targetOrigin !== '*' &&
			entry.peerOrigin &&
			entry.peerOrigin !== targetOrigin
		) {
			return false;
		}
		const payload: VdomPeerPayload = {
			sourceTabId: this.tabId,
			sourceOrigin: this.origin,
			targetOrigin,
			data,
		};
		try {
			if (this.useWireProtocol) {
				sendWireFrame(entry.port, WIRE_OP.POST_MESSAGE, payload);
			} else {
				entry.port.postMessage({ type: 'STOMP_PEER_MSG', ...payload });
			}
		} catch {
			return false;
		}
		return true;
	}

	addStylesheet(css: string, baseUrl = this.url): number {
		if (!this.styleEngine || !this.mutationRing) return -1;
		const { sheetId } = this.styleEngine.addStylesheet(css, {
			baseUrl,
			namespaceCustomProps: true,
			scopeViewportUnits: true,
		});
		const sheetText =
			baseUrl && baseUrl !== this.url
				? `/*@vdom-base:${safeCssBaseCommentUrl(baseUrl)}*/\n${css}`
				: css;
		this.pushMutation({
			op: MUTATION_OP.SET_SHEET,
			sheetId,
			cssText: sheetText,
		});
		this.flushMutations();
		return sheetId;
	}

	private drainPendingAdSlots(): void {
		if (this.disposed || this.pendingAdSlots.length === 0) return;
		const slots = this.pendingAdSlots.splice(0, this.pendingAdSlots.length);
		for (const slot of slots) {
			this.send(
				WIRE_OP.CUSTOM,
				{
					kind: 'AD_SLOT',
					type: 'AD_SLOT',
					tabId: this.tabId,
					slot,
				},
				'STOMP_AD_SLOT',
			);
		}
	}

	private cancelScheduledFlush(): void {
		if (this.flushTimer !== null) {
			clearTimeout(this.flushTimer);
			this.flushTimer = null;
		}
		this.flushScheduled = false;
	}

	private scheduleMutationFlush(): void {
		if (this.flushScheduled || this.disposed) return;
		this.flushScheduled = true;
		this.flushTimer = setTimeout(() => {
			this.flushTimer = null;
			this.flushScheduled = false;
			if (
				!this.disposed &&
				(this.pendingMutationCount > 0 ||
					this.deferredMutationCmd !== null ||
					this.adoptedStyleSheetsDirty ||
					this.pendingAdoptedSheetSyncs.size > 0 ||
					this.pendingAdSlots.length > 0)
			) {
				this.flushMutations();
			}
		}, VdomWorkerRuntime.MUTATION_FLUSH_COALESCE_MS);
	}

	private flushMutationsOrSheets(): void {
		if (
			this.mutationRing &&
			(this.pendingMutationCount > 0 || this.deferredMutationCmd !== null)
		) {
			this.flushMutations();
		} else {
			this.drainPendingAdoptedSheetSyncs();
		}
	}

	flushMutations(): number {
		this.drainPendingAdoptedSheetSyncs();
		this.drainDeferredMutation();
		if (!this.mutationRing || this.pendingMutationCount === 0) {
			this.cancelScheduledFlush();
			this.drainPendingAdSlots();
			return 0;
		}
		const count = this.pendingMutationCount;
		this.pendingMutationCount = 0;
		this.cancelScheduledFlush();

		if (this.mutationRing.mode === 'sab') {
			this.send(
				WIRE_OP.MUTATIONS,
				this.useWireProtocol
					? EMPTY_BYTES
					: { tabId: this.tabId, mode: 'sab', count },
				'STOMP_MUTATIONS',
			);
			this.doc?._markPendingRemovedDestroyedOnHost();
			this.drainPendingAdSlots();
			return count;
		}

		if (this.useWireProtocol) {
			const payload =
				this.mutationRing.flushTransferablePrefixed(WIRE_HEADER_BYTES);
			if (!payload) {
				this.drainPendingAdSlots();
				return 0;
			}
			// Pass raw Uint8Array with 12-byte reserved header so WireProtocol skips
			// TLV, LZ4-compresses directly, or writes the frame header in-place.
			this.send(WIRE_OP.MUTATIONS, payload, 'STOMP_MUTATIONS', {
				inPlaceHeader: true,
			});
		} else {
			const buffer = this.mutationRing.flushTransferable();
			if (!buffer) {
				this.drainPendingAdSlots();
				return 0;
			}
			this.send(WIRE_OP.MUTATIONS, new Uint8Array(buffer), 'STOMP_MUTATIONS');
		}
		this.doc?._markPendingRemovedDestroyedOnHost();
		this.drainPendingAdSlots();
		return count;
	}

	private drainDeferredMutation(): void {
		const deferred = this.deferredMutationCmd;
		if (!deferred) return;
		this.deferredMutationCmd = null;
		if (this.mutationRing && this.mutationRing.push(deferred)) {
			this.pendingMutationCount++;
		}
	}

	private pushMutation(cmd: MutationCommand): void {
		if (!this.mutationRing) return;
		// Isolate large stylesheets (e.g. GitHub's 839KB primer CSS) into their
		// own WIRE_OP.MUTATIONS frame so batches never blow past proxy/WS caps.
		const isLargeSheet =
			cmd.op === MUTATION_OP.SET_SHEET &&
			typeof cmd.cssText === 'string' &&
			cmd.cssText.length >= 131_072;
		if (isLargeSheet && this.pendingMutationCount > 0) {
			this.flushMutations();
		}
		const prev = this.deferredMutationCmd;
		if (prev !== null) {
			if (
				prev.op === MUTATION_OP.SET_TEXT &&
				cmd.op === MUTATION_OP.SET_TEXT &&
				prev.nodeId === cmd.nodeId
			) {
				this.deferredMutationCmd = cmd;
				return;
			}
			if (
				prev.op === MUTATION_OP.SET_ATTR &&
				cmd.op === MUTATION_OP.SET_ATTR &&
				prev.nodeId === cmd.nodeId &&
				prev.name === cmd.name
			) {
				this.deferredMutationCmd = cmd;
				return;
			}
			this.deferredMutationCmd = null;
			if (this.mutationRing.push(prev)) {
				this.pendingMutationCount++;
				if (this.pendingMutationCount >= 4096) {
					this.flushMutations();
				} else if (!this.isParsingHtml && !this.flushScheduled) {
					this.scheduleMutationFlush();
				}
			}
		}
		if (cmd.op === MUTATION_OP.SET_TEXT || cmd.op === MUTATION_OP.SET_ATTR) {
			this.deferredMutationCmd = cmd;
			if (!this.isParsingHtml && !this.flushScheduled) {
				this.scheduleMutationFlush();
			}
			return;
		}
		if (this.mutationRing.push(cmd)) {
			this.pendingMutationCount++;
			if (
				(cmd.op === MUTATION_OP.SET_SHEET &&
					typeof cmd.cssText === 'string' &&
					cmd.cssText.length >= 131_072) ||
				this.pendingMutationCount >= 4096
			) {
				this.flushMutations();
				return;
			}
			if (!this.isParsingHtml && !this.flushScheduled) {
				this.scheduleMutationFlush();
			}
		}
	}

	private markSubtreeLayoutDirty(nodeId: number, maxNodes = 64): void {
		const mark = this.domBridge?.markLayoutDirty;
		if (!mark || nodeId <= 0) return;
		mark(nodeId);
		const root = this.doc?.getNodeById(nodeId);
		if (!(root instanceof VirtualElement)) return;
		const queue: VirtualElement[] = [root];
		let head = 0;
		let marked = 1;
		while (head < queue.length && marked < maxNodes) {
			const cur = queue[head++];
			const childNodes = cur._childNodes;
			for (let i = 0; i < childNodes.length && marked < maxNodes; i++) {
				const child = childNodes[i];
				if (child instanceof VirtualElement && child.nodeId > 0) {
					mark(child.nodeId);
					marked++;
					if (child._childNodes.length > 0) {
						queue.push(child);
					}
				}
			}
		}
	}

	private onDocumentMutation(ev: DocumentMutationEvent): void {
		if (!this.isParsingHtml) {
			this.ssrMutationCount += 1;
		}
		if (this.domBridge?.markLayoutDirty) {
			switch (ev.kind) {
				case 'setAttribute':
				case 'removeAttribute': {
					const attrLower = ev.name.toLowerCase();
					if (
						attrLower === 'style' ||
						attrLower === 'class' ||
						attrLower === 'id' ||
						attrLower === 'width' ||
						attrLower === 'height' ||
						attrLower === 'hidden' ||
						attrLower === 'open' ||
						attrLower === 'aria-hidden' ||
						attrLower === 'aria-expanded' ||
						attrLower === 'active' ||
						attrLower === 'is-active' ||
						attrLower === 'src' ||
						attrLower === 'srcset' ||
						attrLower === 'colspan' ||
						attrLower === 'rowspan' ||
						attrLower === 'size' ||
						attrLower === 'rows' ||
						attrLower === 'cols'
					) {
						this.markSubtreeLayoutDirty(ev.nodeId);
					} else {
						this.domBridge.markLayoutCleanVersion?.();
					}
					break;
				}
				case 'append':
				case 'insertBefore':
				case 'remove':
					this.domBridge.markLayoutDirty(ev.parentId);
					this.markSubtreeLayoutDirty(ev.childId);
					break;
				case 'setText': {
					const textNode = this.doc?.getNodeById(ev.nodeId);
					if (textNode?.parentNode?.nodeId) {
						this.domBridge.markLayoutDirty(textNode.parentNode.nodeId);
					} else {
						this.domBridge.markLayoutCleanVersion?.();
					}
					break;
				}
				case 'setStyle':
					this.markSubtreeLayoutDirty(ev.nodeId);
					break;
				default:
					this.domBridge.markLayoutCleanVersion?.();
					break;
			}
		}
		switch (ev.kind) {
			case 'createElement':
				if (ev.tagName === '#shadow-root') {
					this.emittedShadowRoots.add(ev.nodeId);
				}
				this.pushMutation({
					op: MUTATION_OP.CREATE_EL,
					nodeId: ev.nodeId,
					tagName: ev.tagName,
				});
				if (ev.tagName === 'iframe' && !this.iframeNodes.has(ev.nodeId)) {
					this.iframeNodes.set(ev.nodeId, {
						src: '',
						srcdoc: '',
						name: '',
						emitted: false,
					});
				}
				break;
			case 'createText':
				this.pushMutation({
					op: MUTATION_OP.CREATE_TEXT,
					nodeId: ev.nodeId,
					text: ev.data,
				});
				break;
			case 'setAttribute': {
				this.pushMutation({
					op: MUTATION_OP.SET_ATTR,
					nodeId: ev.nodeId,
					name: ev.name,
					value: ev.value,
				});
				const iframeEntry = this.iframeNodes.get(ev.nodeId);
				if (iframeEntry) {
					const attrLower = ev.name.toLowerCase();
					if (attrLower === 'name') {
						iframeEntry.name = ev.value;
					} else if (attrLower === 'src' || attrLower === 'srcdoc') {
						if (attrLower === 'src') iframeEntry.src = ev.value;
						else iframeEntry.srcdoc = ev.value;
						const node = this.doc?.getNodeById(ev.nodeId);
						if (iframeEntry.emitted) {
							this.emitChildFrameNavigate(ev.nodeId, iframeEntry);
						} else if (node && node.isConnected) {
							this.emitChildFrameCreate(ev.nodeId, iframeEntry);
						}
					}
				} else if (!this.isParsingHtml) {
					const node = this.doc?.getNodeById(ev.nodeId);
					if (node instanceof VirtualElement && node.isConnected) {
						const attrLower = ev.name.toLowerCase();
						if (node.localName === 'script' && attrLower === 'src') {
							this.maybeExecuteDynamicScript(node);
						} else if (
							node.localName === 'link' &&
							(attrLower === 'href' || attrLower === 'rel')
						) {
							this.dynamicLinks.add(node);
							this.maybeLoadStylesheetLink(node, this.loadGeneration);
						} else if (
							node.localName === 'style' &&
							attrLower === 'data-ready-src'
						) {
							this.syncStyleElement(node);
						} else if (node.localName === 'meta') {
							this.emitPageMeta();
						}
					}
				}
				break;
			}
			case 'removeAttribute': {
				this.pushMutation({
					op: MUTATION_OP.REMOVE_ATTR,
					nodeId: ev.nodeId,
					name: ev.name,
				});
				if (!this.isParsingHtml) {
					const node = this.doc?.getNodeById(ev.nodeId);
					if (
						node instanceof VirtualElement &&
						node.isConnected &&
						node.localName === 'meta'
					) {
						this.emitPageMeta();
					}
				}
				break;
			}
			case 'append': {
				this.ensureParentShadowRootEmitted(ev.parentId);
				this.pushMutation({
					op: MUTATION_OP.APPEND,
					parentId: ev.parentId,
					childId: ev.childId,
				});
				this.inspectInsertedNode(ev.parentId, ev.childId);
				break;
			}
			case 'insertBefore': {
				this.ensureParentShadowRootEmitted(ev.parentId);
				let resolvedRefId = ev.refId;
				if (resolvedRefId > 0 && this.doc) {
					let refNode = this.doc.getNodeById(resolvedRefId);
					while (refNode && refNode.nodeType === 8) {
						refNode = refNode.nextSibling;
					}
					resolvedRefId = refNode ? refNode.nodeId : 0;
				}
				this.pushMutation({
					op: MUTATION_OP.INSERT_BEFORE,
					parentId: ev.parentId,
					childId: ev.childId,
					refId: resolvedRefId,
				});
				this.inspectInsertedNode(ev.parentId, ev.childId);
				break;
			}
			case 'remove': {
				if (this.isParsingHtml) {
					this.removedDuringHtmlParse.add(ev.childId);
				}
				this.pushMutation({
					op: MUTATION_OP.REMOVE,
					parentId: ev.parentId,
					childId: ev.childId,
				});
				const cleanupRemovedNodeId = (nid: number): void => {
					this.pendingIFramePostMessages.delete(nid);
					const removedIframe = this.iframeNodes.get(nid);
					if (removedIframe) {
						if (removedIframe.emitted) {
							removedIframe.emitted = false;
							this.widgetRelay?.disposePeer('parent-to-child', nid);
							this.send(
								WIRE_OP.CHILD_FRAME_REMOVE,
								{ parentTabId: this.tabId, nodeId: nid },
								'STOMP_CHILD_FRAME_REMOVE',
							);
						}
						this.iframeNodes.delete(nid);
					}
					const removedSheetId = this.styleSheetIds.get(nid);
					if (removedSheetId !== undefined) {
						if (removedSheetId < 0x40000000) {
							this.styleEngine?.removeStylesheet(removedSheetId);
						}
						this.styleSheetIds.delete(nid);
						this.pushMutation({
							op: MUTATION_OP.SET_SHEET,
							sheetId: removedSheetId,
							cssText: '',
						});
					}
					this.loadedLinkUrls.delete(nid);
					this.transferredCanvases.delete(nid);
					this.domBridge?.releaseCanvas?.(nid);
				};
				cleanupRemovedNodeId(ev.childId);
				if (
					this.styleSheetIds.size > 0 ||
					this.loadedLinkUrls.size > 0 ||
					this.iframeNodes.size > 0 ||
					this.pendingIFramePostMessages.size > 0 ||
					this.transferredCanvases.size > 0
				) {
					const removedNode = this.doc?.getNodeById(ev.childId);
					if (removedNode) {
						const shadow =
							removedNode instanceof VirtualElement
								? removedNode._vdomShadowRoot
								: null;
						const childLen = removedNode.childNodes.length;
						const shadowLen = shadow ? shadow.childNodes.length : 0;
						if (childLen > 0 || shadowLen > 0) {
							const stack: VirtualNode[] =
								childLen > 0 ? removedNode.childNodes.slice() : [];
							if (shadow && shadowLen > 0) {
								for (let i = 0; i < shadowLen; i++) {
									stack.push(shadow.childNodes[i]);
								}
							}
							while (stack.length > 0) {
								const cur = stack.pop()!;
								cleanupRemovedNodeId(cur.nodeId);
								for (let i = 0; i < cur.childNodes.length; i++) {
									stack.push(cur.childNodes[i]);
								}
								if (cur instanceof VirtualElement && cur._vdomShadowRoot) {
									for (
										let i = 0;
										i < cur._vdomShadowRoot.childNodes.length;
										i++
									) {
										stack.push(cur._vdomShadowRoot.childNodes[i]);
									}
								}
							}
						}
					}
				}
				if (!this.isParsingHtml) {
					const removedNode = this.doc?.getNodeById(ev.childId);
					if (
						removedNode instanceof VirtualElement &&
						(removedNode.localName === 'meta' ||
							removedNode.getElementsByTagName('meta').length > 0)
					) {
						this.emitPageMeta();
					}
				}
				break;
			}
			case 'setText': {
				this.pushMutation({
					op: MUTATION_OP.SET_TEXT,
					nodeId: ev.nodeId,
					text: ev.data,
				});
				const textNode = this.doc?.getNodeById(ev.nodeId);
				if (textNode?.parentNode instanceof VirtualElement) {
					if (textNode.parentNode.localName === 'style') {
						this.syncStyleElement(textNode.parentNode);
					} else if (
						!this.isParsingHtml &&
						textNode.parentNode.localName === 'script'
					) {
						this.maybeExecuteDynamicScript(textNode.parentNode);
					}
				}
				break;
			}
			case 'setStyle':
				this.pushMutation({
					op: MUTATION_OP.SET_STYLE,
					nodeId: ev.nodeId,
					name: ev.name,
					value: ev.value,
				});
				break;
			case 'customElementDefined':
				this.pushMutation({
					op: MUTATION_OP.SET_ATTR,
					nodeId: ev.nodeId,
					name: 'data-vdom-defined',
					value: '',
				});
				break;
		}
	}

	private queueOrExecuteDynamicScript(scriptEl: VirtualElement): void {
		if (this.doc && this.doc._insertBatchDepth > 0) {
			this.deferredBatchScripts.push(scriptEl);
			return;
		}
		this.maybeExecuteDynamicScript(scriptEl);
	}

	private drainDeferredBatchScripts(): void {
		if (this.deferredBatchScripts.length === 0) return;
		const scripts = this.deferredBatchScripts.splice(0);
		for (let i = 0; i < scripts.length; i++) {
			this.maybeExecuteDynamicScript(scripts[i]);
		}
	}

	private inspectInsertedNode(parentId: number, childId: number): void {
		if (!this.doc) return;
		const parent = this.doc.getNodeById(parentId);
		const child = this.doc.getNodeById(childId);

		if (parent instanceof VirtualElement) {
			if (parent.localName === 'style') {
				this.syncStyleElement(parent);
			} else if (!this.isParsingHtml && parent.localName === 'script') {
				this.queueOrExecuteDynamicScript(parent);
			}
		}
		if (!child) return;

		// During parseHTML, _connectSubtreeNodes emits append post-order for every
		// descendant, so recursing here re-walks subtrees O(N * depth). However,
		// when a subtree is reparented during parseHTML (e.g. parseHTMLDocumentInto
		// moving nodes into <head>/<body>), 'remove' cleared descendant
		// styleSheetIds/iframes and _connectSubtreeNodes does not re-emit
		// descendant appends, so we must walk its descendants to re-sync them.
		const reparentedDuringParse =
			this.isParsingHtml &&
			this.removedDuringHtmlParse.size > 0 &&
			this.removedDuringHtmlParse.delete(childId);
		this.walkInsertedSubtree(
			child,
			this.isParsingHtml && !reparentedDuringParse,
		);
	}

	private ensureShadowRootEmitted(sr: VirtualShadowRoot): void {
		if (this.emittedShadowRoots.has(sr.nodeId)) return;
		this.emittedShadowRoots.add(sr.nodeId);
		this.pushMutation({
			op: MUTATION_OP.CREATE_EL,
			nodeId: sr.nodeId,
			tagName: '#shadow-root',
		});
		if (sr.host && sr.host.nodeId > 0) {
			this.pushMutation({
				op: MUTATION_OP.APPEND,
				parentId: sr.host.nodeId,
				childId: sr.nodeId,
			});
		}
	}

	private ensureParentShadowRootEmitted(parentId: number): void {
		const parentNode = this.doc?.getNodeById(parentId);
		if (parentNode instanceof VirtualShadowRoot) {
			this.ensureShadowRootEmitted(parentNode);
		}
	}

	private isInsideNoscript(node: VirtualNode): boolean {
		let cur: VirtualNode | null = node.parentNode;
		while (cur) {
			if (cur instanceof VirtualElement && cur.localName === 'noscript') {
				return true;
			}
			cur = cur.parentNode;
		}
		return false;
	}

	private walkInsertedSubtree(
		node: VirtualNode,
		skipDescendants = false,
	): void {
		if (node instanceof VirtualElement) {
			if (node.localName === 'iframe') {
				if (this.isInsideNoscript(node)) {
					return;
				}
				let entry = this.iframeNodes.get(node.nodeId);
				if (!entry) {
					entry = { src: '', srcdoc: '', name: '', emitted: false };
					this.iframeNodes.set(node.nodeId, entry);
				}
				entry.src = node.getAttribute('src') ?? entry.src;
				entry.srcdoc = node.getAttribute('srcdoc') ?? entry.srcdoc;
				entry.name = node.getAttribute('name') ?? entry.name;
				if (!entry.emitted && node.isConnected) {
					this.emitChildFrameCreate(node.nodeId, entry);
				}
			} else if (node.localName === 'style') {
				this.syncStyleElement(node);
			} else if (!this.isParsingHtml) {
				if (node.localName === 'script') {
					this.queueOrExecuteDynamicScript(node);
				} else if (node.localName === 'link') {
					this.dynamicLinks.add(node);
					this.maybeLoadStylesheetLink(node, this.loadGeneration);
				} else if (node.localName === 'meta') {
					this.emitPageMeta();
				}
			}
			if (node._vdomShadowRoot) {
				this.ensureShadowRootEmitted(node._vdomShadowRoot);
				if (!skipDescendants) {
					for (let i = 0; i < node._vdomShadowRoot.childNodes.length; i++) {
						this.walkInsertedSubtree(node._vdomShadowRoot.childNodes[i]);
					}
				}
			}
		}

		if (!skipDescendants) {
			for (let i = 0; i < node.childNodes.length; i++) {
				this.walkInsertedSubtree(node.childNodes[i]);
			}
		}
	}

	private emitChildFrameCreate(nodeId: number, entry: IframeTrackEntry): void {
		entry.emitted = true;
		this.send(
			WIRE_OP.CHILD_FRAME_CREATE,
			{
				tabId: this.tabId,
				parentTabId: this.tabId,
				nodeId,
				src: entry.src,
				srcdoc: entry.srcdoc,
				name: entry.name,
			},
			'STOMP_CHILD_FRAME',
		);
		this.flushPendingIFramePostMessages(nodeId);
	}

	private flushPendingIFramePostMessages(nodeId: number): void {
		const queued = this.pendingIFramePostMessages.get(nodeId);
		if (!queued || queued.length === 0) {
			this.pendingIFramePostMessages.delete(nodeId);
			return;
		}
		this.pendingIFramePostMessages.delete(nodeId);
		if (this.disposed || !this.widgetRelay) return;
		for (let i = 0; i < queued.length; i++) {
			const item = queued[i];
			this.widgetRelay.sendFramePostMessage({
				direction: 'parent-to-child',
				nodeId,
				message: item.message,
				sourceOrigin: item.sourceOrigin,
				targetOriginOrOptions: item.targetOriginOrOptions,
				transfer: item.transfer,
			});
		}
	}

	private emitChildFrameNavigate(
		nodeId: number,
		entry: IframeTrackEntry,
	): void {
		this.send(
			WIRE_OP.CHILD_FRAME_NAVIGATE,
			{
				tabId: this.tabId,
				parentTabId: this.tabId,
				nodeId,
				src: entry.src,
				srcdoc: entry.srcdoc,
				name: entry.name,
			},
			'STOMP_CHILD_FRAME',
		);
	}

	private syncStyleElement(styleEl: VirtualElement): void {
		if (!this.styleEngine || !this.mutationRing) return;
		let ancestor: VirtualNode | null = styleEl.parentNode;
		let inert = false;
		while (ancestor) {
			if (
				ancestor instanceof VirtualElement &&
				(ancestor.localName === 'noscript' || ancestor.localName === 'template')
			) {
				inert = true;
				break;
			}
			ancestor = ancestor.parentNode;
		}
		const rawCss = inert ? '' : styleEl.textContent;
		const hasRawCss = hasNonWhitespace(rawCss);
		const css = hasRawCss
			? wrapCssWithMedia(rawCss, styleEl.getAttribute('media') ?? '')
			: rawCss;
		const prevSheetId = this.styleSheetIds.get(styleEl.nodeId);
		if (!hasRawCss || !hasNonWhitespace(css)) {
			if (prevSheetId !== undefined) {
				if (prevSheetId < 0x40000000) {
					this.styleEngine.removeStylesheet(prevSheetId);
				}
				this.pushMutation({
					op: MUTATION_OP.SET_SHEET,
					sheetId: prevSheetId,
					cssText: '',
				});
			}
			return;
		}

		if (prevSheetId !== undefined) {
			if (prevSheetId < 0x40000000) {
				this.styleEngine.removeStylesheet(prevSheetId);
			}
			this.pushMutation({
				op: MUTATION_OP.SET_SHEET,
				sheetId: prevSheetId,
				cssText: '',
			});
		}
		const readySrc = (styleEl.getAttribute('data-ready-src') ?? '').trim();
		const styleBaseUrl = readySrc
			? resolveUrlAgainst(readySrc, this.url)
			: this.url;
		const rootNode = styleEl.getRootNode();
		const isShadowSheet =
			rootNode instanceof VirtualShadowRoot && rootNode.nodeId > 0;
		const sheetId = isShadowSheet
			? this.nextShadowSheetId++
			: this.styleEngine.addStylesheet(css, {
					baseUrl: styleBaseUrl,
					namespaceCustomProps: true,
					scopeViewportUnits: true,
				}).sheetId;
		this.styleSheetIds.set(styleEl.nodeId, sheetId);
		let emittedCss =
			styleBaseUrl && styleBaseUrl !== this.url
				? `/*@vdom-base:${safeCssBaseCommentUrl(styleBaseUrl)}*/\n${css}`
				: css;
		if (isShadowSheet) {
			this.ensureShadowRootEmitted(rootNode);
			emittedCss = `/*@vdom-sr:${rootNode.nodeId}*/\n${emittedCss}`;
		}
		this.pushMutation({
			op: MUTATION_OP.SET_SHEET,
			sheetId,
			cssText: emittedCss,
		});
	}

	private teardownSession(): void {
		this.loadGeneration += 1;
		this.pendingBlockingSheetsPromise = null;
		// Start Cache API lowerer hydration immediately so it overlaps with HTML
		// parsing, CSS scoping, and subresource fetches.
		void hydratePersistentLowerCache();
		if (this.activeRenderGateTimer !== null) {
			clearTimeout(this.activeRenderGateTimer);
			this.activeRenderGateTimer = null;
		}
		this.activeMediaQueryLists.clear();
		if (this.rafIdleTimer !== null) {
			clearInterval(this.rafIdleTimer);
			this.rafIdleTimer = null;
		}
		this.offloadedFromRemote = false;
		this.returnToRemoteEmitted = false;
		this.cancelPendingResizeDispatch();
		if (this.domBridge) {
			try {
				this.domBridge.dispose();
			} catch {
				// Ignore domBridge teardown errors during dispose.
			}
			this.domBridge = null;
		}
		this.windowObject = null;
		this.windowDispatchEvent = null;
		this.currentScriptStack.length = 0;
		this.currentScriptExecGen++;
		if (this.doc) {
			this.doc.setMutationSink(null);
			try {
				this.doc.dispose();
			} catch {
				// Ignore document teardown errors during dispose.
			}
			this.doc = null;
		}
		if (this.realm) {
			try {
				this.realm.dispose();
			} catch {
				// Ignore realm teardown errors during dispose.
			}
			this.realm = null;
		}
		if (this.styleEngine) {
			this.styleEngine.clear();
			this.styleEngine = null;
		}
		for (const pending of this.pendingResourceFetches.values()) {
			pending.reject(new Error('VdomWorkerRuntime session ended'));
		}
		this.pendingResourceFetches.clear();
		for (const pending of this.pendingBinaryResourceFetches.values()) {
			pending.reject(new Error('VdomWorkerRuntime session ended'));
		}
		this.pendingBinaryResourceFetches.clear();
		for (const entry of this.pendingStreamFetches.values()) {
			if (!entry.closed && entry.controller) {
				entry.closed = true;
				try {
					entry.controller.error(new Error('VdomWorkerRuntime session ended'));
				} catch {
					// Already closed.
				}
			}
		}
		this.pendingStreamFetches.clear();
		this.mutationRing = null;
		this.geometryCache = null;
		this.pendingMutationCount = 0;
		this.deferredMutationCmd = null;
		this.cancelScheduledFlush();
		this.pendingAdoptedSheetSyncs.clear();
		this.pendingAdSlots.length = 0;
		this.iframeNodes.clear();
		this.pendingIFramePostMessages.clear();
		this.emittedShadowRoots.clear();
		this.widgetRelay?.dispose();
		this.widgetRelay = null;
		this.styleSheetIds.clear();
		this.adoptedSheetBindings.clear();
		this.hostExtendedLayout.clear();
		this.pendingAdoptedSheetSyncs.clear();
		this.adoptedStyleSheetsDirty = false;
		this.loadedLinkUrls.clear();
		this.loadedLinkKeys.clear();
		this.executedScripts = new WeakSet<VirtualElement>();
		this.dynamicScripts = new WeakSet<VirtualElement>();
		this.dynamicLinks = new WeakSet<VirtualElement>();
		this.deferredBatchScripts = [];
		this.rawInitialHtml = '';
		this.executedScriptKeys.clear();
		this.skipScriptKeys.clear();
		this.ssrMutationCount = 0;
		this.ssrBudgetExceeded = false;
		this.lastResumeResult = null;
		this.pendingSsrState = null;
		this.orderedDynamicScripts.length = 0;
		this.orderedDynamicScriptsHead = 0;
		this.preloadedBlockingScripts = new WeakMap<
			VirtualElement,
			PreloadedBlockingScript
		>();
		this.pendingAsyncScriptLaunchers.clear();
		this.preloadedResources.clear();
		this.preloadedResourceBytes = 0;
		this.activePreloadCount = 0;
		this.highPriorityPreloadQueue.length = 0;
		this.highPriorityPreloadHead = 0;
		this.normalPriorityPreloadQueue.length = 0;
		this.normalPriorityPreloadHead = 0;
		this.preloadQueue.length = 0;
		this.preloadQueueHead = 0;
		for (const pending of this.pendingWebStoreCalls.values()) {
			pending.reject(new Error('VdomWorkerRuntime session ended'));
		}
		this.pendingWebStoreCalls.clear();
		this.webStoreEventListeners.clear();
		this.importMap = { imports: {}, scopes: {} };
		this.moduleCache.clear();
		this.modulePending.clear();
		for (const entry of this.peerPorts.values()) {
			try {
				entry.port.onmessage = null;
				entry.port.close?.();
			} catch {
				// Ignore port close errors during teardown.
			}
		}
		this.peerPorts.clear();
		this.mediaEventListeners.clear();
		this.transferredCanvases.clear();
		this.canvasTransferListeners.clear();
		this.wsEventListeners.clear();
		this.originLocalStorage.clear();
		this.lastEmittedTitle = '';
		this.lastEmittedIcon = null;
		this.lastEmittedDescription = null;
		this.lastEmittedThemeColor = null;
		this.lastEmittedPageColorScheme = null;
		this.ssrDomContentLoadedFired = false;
		this.ssrLoadFired = false;
		this.installedMatchMediaFn = null;
		this.initialized = false;
	}

	private applySeedLocalStorage(
		origin: string,
		entries: Record<string, string>,
	): void {
		if (!origin || origin === 'null') return;
		let bucket = this.originLocalStorage.get(origin);
		if (!bucket) {
			bucket = new Map<string, string>();
			this.originLocalStorage.set(origin, bucket);
		} else {
			bucket.clear();
		}
		for (const k in entries) {
			if (!Object.prototype.hasOwnProperty.call(entries, k)) continue;
			const v = entries[k];
			if (typeof v === 'string') {
				bucket.set(k, v);
			}
		}
	}

	private seedRealmLocalStorage(realm: StompRealm, origin: string): void {
		if (!origin || origin === 'null') return;
		const bucket = this.originLocalStorage.get(origin);
		if (!bucket || bucket.size === 0) return;
		const virtualStore = realm.environment.localStorage;
		this.suppressLocalStorageSync = true;
		try {
			for (const [k, v] of bucket.entries()) {
				virtualStore.setItem(k, v);
			}
		} finally {
			this.suppressLocalStorageSync = false;
		}
	}

	private handleGuestLocalStorageChange(
		origin: string,
		key: string | null,
		newValue: string | null,
	): void {
		if (
			this.suppressLocalStorageSync ||
			this.disposed ||
			!origin ||
			origin === 'null'
		) {
			return;
		}
		let bucket = this.originLocalStorage.get(origin);
		if (!bucket) {
			bucket = new Map<string, string>();
			this.originLocalStorage.set(origin, bucket);
		}
		if (key === null) {
			bucket.clear();
		} else if (newValue === null) {
			bucket.delete(key);
		} else {
			bucket.set(key, newValue);
		}
		this.send(
			WIRE_OP.CUSTOM,
			{
				kind: 'LOCAL_STORAGE_CHANGE',
				type: 'LOCAL_STORAGE_CHANGE',
				tabId: this.tabId,
				origin,
				key,
				value: newValue,
			},
			'STOMP_LOCAL_STORAGE_CHANGE',
		);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		const tabId = this.tabId;
		this.teardownSession();
		this.send(WIRE_OP.DISPOSE, { tabId }, 'STOMP_DISPOSED');
	}
}

const MAX_REPORTED_UNHANDLED_REJECTIONS = 20;

export function createUnhandledRejectionReporter(
	log: (msg: string, reason: unknown) => void = (msg, reason) => {
		if (typeof console !== 'undefined' && typeof console.error === 'function') {
			if (
				reason !== undefined &&
				typeof reason === 'object' &&
				reason !== null
			) {
				console.error(msg, reason);
			} else {
				console.error(msg);
			}
		}
	},
	maxReports = MAX_REPORTED_UNHANDLED_REJECTIONS,
): (ev: Event) => void {
	const seen = new Set<string>();
	let reported = 0;
	return (ev: Event): void => {
		try {
			ev.preventDefault();
		} catch {
			// not cancelable
		}
		if (reported >= maxReports) return;
		const reason = (ev as { reason?: unknown }).reason;
		let key: string;
		if (reason instanceof Error) {
			key = `${reason.name}: ${reason.message}`;
		} else if (typeof reason === 'string') {
			key = reason;
		} else if (
			typeof reason === 'object' &&
			reason !== null &&
			(typeof (reason as { name?: unknown }).name === 'string' ||
				typeof (reason as { message?: unknown }).message === 'string')
		) {
			const errName =
				typeof (reason as { name?: unknown }).name === 'string' &&
				(reason as { name: string }).name
					? (reason as { name: string }).name
					: 'Error';
			const errMsg =
				typeof (reason as { message?: unknown }).message === 'string'
					? (reason as { message: string }).message
					: '';
			key = errMsg ? `${errName}: ${errMsg}` : errName;
		} else {
			try {
				key = String(reason);
			} catch {
				key = '[unstringifiable rejection reason]';
			}
		}
		if (seen.has(key)) return;
		seen.add(key);
		reported++;
		try {
			log(
				`[vdomWorker] unhandledrejection (${reported}/${maxReports}): ${key}`,
				reason,
			);
		} catch {
			// never throw from rejection logger
		}
	};
}

// Auto-attach only inside a real DedicatedWorkerGlobalScope so importing this
// module in Node or the browser main thread has zero global side effects.
if (
	typeof DedicatedWorkerGlobalScope !== 'undefined' &&
	typeof self !== 'undefined' &&
	self instanceof DedicatedWorkerGlobalScope
) {
	const workerSelf = self as DedicatedWorkerGlobalScope;
	const runtimes = new Map<string, VdomWorkerRuntime>();
	let defaultTabId = '';
	let multiplexed = false;

	// Guest pages (Reddit's Lit components, YouTube's Polymer) throw and reject
	// freely; none of that may kill the worker. Errors still reach the guest's
	// own handlers, we only stop the default "uncaught" worker termination.
	// Unhandled rejections are additionally logged with dedupe and a per-worker
	// cap so silent framework failures (e.g. Lit update errors) are diagnosable.
	const swallow = (ev: Event): void => {
		try {
			ev.preventDefault();
		} catch {
			// not cancelable
		}
	};
	const onUnhandledRejection = createUnhandledRejectionReporter();
	try {
		workerSelf.addEventListener('error', swallow);
		workerSelf.addEventListener('unhandledrejection', onUnhandledRejection);
	} catch {
		// no event target support
	}
	// A DataCloneError (a guest value that cannot be cloned) or a detached
	// buffer must drop that one message, never throw into the runtime.
	const rawPost = workerSelf.postMessage.bind(workerSelf);
	const safePost = (msg: unknown, transfer?: Transferable[]): void => {
		try {
			rawPost(msg, transfer ?? []);
		} catch {
			// drop the unclonable message
		}
	};

	const runtimeTabIds = new WeakMap<VdomWorkerRuntime, string>();
	const getOrCreateRuntime = (
		tabId: string,
		isInit = false,
	): VdomWorkerRuntime => {
		let rt = runtimes.get(tabId);
		if (
			!rt &&
			isInit &&
			tabId !== 'default' &&
			runtimes.size === 1 &&
			runtimes.has('default')
		) {
			// Adopt a pre-INIT placeholder runtime (e.g., created by an early
			// PORT_CONNECT lacking tabId) instead of leaving a ghost 'default'
			// entry that steals subsequent messages without a tabId field.
			const placeholder = runtimes.get('default')!;
			runtimes.delete('default');
			runtimes.set(tabId, placeholder);
			runtimeTabIds.set(placeholder, tabId);
			defaultTabId = tabId;
			return placeholder;
		}
		if (!rt) {
			rt = new VdomWorkerRuntime(
				{
					postMessage(msg, transfer) {
						const currentId = runtimeTabIds.get(rt!) ?? tabId;
						if (multiplexed) {
							safePost({ __stompTabId: currentId, data: msg }, transfer);
						} else {
							safePost(msg, transfer);
						}
					},
				},
				{ useWireFetch: true },
			);
			runtimes.set(tabId, rt);
			runtimeTabIds.set(rt, tabId);
			if (!defaultTabId) {
				defaultTabId = tabId;
			}
			if (runtimes.size > 1) {
				multiplexed = true;
			}
		}
		return rt;
	};

	workerSelf.onmessage = function vdomWorkerOnMessage(event: MessageEvent) {
		try {
			dispatchWorkerMessage(event);
		} catch (err) {
			try {
				safePost({
					type: 'STOMP_ERROR',
					message: err instanceof Error ? err.message : String(err),
				});
			} catch {
				// nothing left to do
			}
		}
	};

	const deleteRuntime = (tabId: string): void => {
		runtimes.delete(tabId);
		if (defaultTabId === tabId) {
			defaultTabId = runtimes.keys().next().value ?? '';
		}
	};

	function dispatchWorkerMessage(event: MessageEvent): void {
		const raw = event.data;
		const ports = event.ports as unknown as MessagePortLike[];
		// Initialize precompiled WASM modules before tab lookup so modules that
		// arrive ahead of INIT are never dropped in multiplexed worker mode.
		if (
			raw &&
			typeof raw === 'object' &&
			(raw as Record<string, unknown>).type === 'STOMP_WASM_MODULES'
		) {
			applyPrecompiledWasmModules(raw as Record<string, unknown>);
			return;
		}
		if (raw && typeof raw === 'object' && '__stompTabId' in raw) {
			const env = raw as { __stompTabId: unknown; data: unknown };
			const targetTabId =
				typeof env.__stompTabId === 'string' && env.__stompTabId
					? env.__stompTabId
					: defaultTabId || 'default';
			const rt = getOrCreateRuntime(targetTabId);
			rt.handleMessage(env.data, ports);
			if (rt.isDisposed) {
				deleteRuntime(targetTabId);
			}
			return;
		}
		if (isWireFrame(raw)) {
			try {
				const frame = decodeWireFrame<Record<string, unknown>>(raw);
				const payload = frame.payload;
				const msgTabId =
					payload &&
					typeof payload === 'object' &&
					typeof payload.tabId === 'string' &&
					payload.tabId
						? payload.tabId
						: defaultTabId || (!multiplexed ? 'default' : '');
				const rt =
					frame.opcode === WIRE_OP.INIT
						? getOrCreateRuntime(msgTabId || 'default', true)
						: (runtimes.get(msgTabId) ??
							(!multiplexed && runtimes.size === 0
								? getOrCreateRuntime(msgTabId || 'default')
								: undefined));
				if (rt) {
					rt.handleMessage(raw, ports);
					if (rt.isDisposed || frame.opcode === WIRE_OP.DISPOSE) {
						deleteRuntime(msgTabId);
					}
				}
				return;
			} catch (err) {
				console.error('[vdomWorker] dispatchWorkerMessage wire error:', err);
				return;
			}
		}
		if (raw && typeof raw === 'object') {
			const rec = raw as Record<string, unknown>;
			const msgTabId =
				typeof rec.tabId === 'string' && rec.tabId
					? rec.tabId
					: defaultTabId || (!multiplexed ? 'default' : '');
			const rt =
				rec.type === 'INIT'
					? getOrCreateRuntime(msgTabId || 'default', true)
					: (runtimes.get(msgTabId) ??
						(!multiplexed && runtimes.size === 0
							? getOrCreateRuntime(msgTabId || 'default')
							: undefined));
			if (rt) {
				rt.handleMessage(raw, ports);
				if (rt.isDisposed || rec.type === 'DISPOSE') {
					deleteRuntime(msgTabId);
				}
			}
		}
	}
}
