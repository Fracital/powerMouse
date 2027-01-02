// Default ShadowRoot-first rendering container (`renderMode: 'shadow'`).
//
// Replaces real `<iframe>` elements with closed ShadowRoot viewports backed by
// threaded VDOM workers (`VdomWorkerRuntime` + `WorkerPool`), streaming DOM
// mutations and events over Stomp's binary LZ4-block-compressed `WireProtocol`
// (zero JSON serialization) and mounting virtualized child `<iframe>` elements
// recursively as nested closed ShadowRoot child viewports.

import { decodeManifestPayload, PB_FLAG } from '../edgeBundleWire';
import { suggestUrlTypo } from '../omnibox/typoSuggest';
import {
	decodeReadyStatePayload,
	verifyReadyBundle,
	type ReadyStatePayload,
} from '../readyStateWire';
import {
	fastCanonicalOrigin,
	fastHttpStripHash,
	fastPathnameOf,
} from '../urlShape';
import {
	buildBrowserIdentityHeaders,
	ClientCacheManifest,
	decodeDomSnapshotPayload,
	decodeStateHydratePayload,
	decodeWsHandoffPayload,
	EdgeBundleClient,
	normalizeWsHandoffUrl,
	PB_ENTRY_TYPE,
	type DomSnapshotPayload,
	type EdgeBundleClientOptions,
	type PageBundleEntry,
	type StateHydratePayload,
	type WsHandoffPayload,
} from './EdgeBundleClient';
import { RemoteWorkerClient } from './remoteWorkerClient';
import { buildViewportRequestHeaders } from './ResumableRuntime';
import {
	VdomWorkerRuntime,
	type MessagePortLike as VdomPortLike,
	type VdomResourceLoader,
} from './vdomWorker';
import {
	ViewportHost,
	type ForwardedViewportEvent,
	type HostDocumentLike,
	type HostElementLike,
	type HostInteractEvent,
	type HostMediaPreferences,
	type MeasuredNodeLayout,
} from './ViewportHost';
import { sendWasmModulesToWorker } from './wasmModules';
import {
	decodeWireFrame,
	encodeWireFrame,
	isWireFrame,
	SYNC_DIALOG_BUFFER_BYTES,
	SYNC_DIALOG_HEADER_BYTES,
	SYNC_DIALOG_IDX_RESULT_LEN,
	SYNC_DIALOG_IDX_STATE,
	SYNC_DIALOG_IDX_TYPE,
	SYNC_DIALOG_STATE,
	SYNC_DIALOG_TYPE,
	SYNC_LAYOUT_BUFFER_BYTES,
	SYNC_LAYOUT_HEADER_BYTES,
	SYNC_LAYOUT_IDX_LEN,
	SYNC_LAYOUT_IDX_STATE,
	SYNC_LAYOUT_STATE,
	WIRE_OP,
	type WireFrame,
	type WireOpcode,
} from './WireProtocol';
import type {
	HostScreenMetadata,
	WorkerBinaryFetchFn,
	WorkerBinaryFetchResult,
	WorkerDialogHandler,
	WorkerDialogRequest,
	WorkerOpenRequest,
} from './WorkerDomBridge';
import {
	extractSchemefulSite,
	WorkerPool,
	type MessagePortLike,
	type PoolWorkerLike,
	type PoolWorkerMessageEvent,
	type WorkerIsolationMode,
	type WorkerTabHandle,
} from './WorkerPool';
import {
	isWidgetBridgeEnvelope,
	preserveUrlFragment,
	WIDGET_BRIDGE_KIND,
} from './workerWidgetBridge';
import {
	adoptWsHandoff,
	type AdoptWsHandoffResult,
	type OpenTcpStreamFn,
} from './wsHandoff';

const FONT_EXT_RE = /\.(woff2?|ttf|otf|eot)(?:[?#]|$)/i;
const GSTATIC_FONT_RE = /^https?:\/\/fonts\.gstatic\.com\//i;

function isFontAsset(mime: string, href: string): boolean {
	if (
		mime.length >= 5 &&
		(mime.charCodeAt(0) | 32) === 102 &&
		(mime.charCodeAt(1) | 32) === 111 &&
		(mime.charCodeAt(2) | 32) === 110 &&
		(mime.charCodeAt(3) | 32) === 116 &&
		mime.charCodeAt(4) === 47
	) {
		return true;
	}
	if (FONT_EXT_RE.test(href)) return true;
	if (
		href.length >= 26 &&
		((href.charCodeAt(7) | 32) === 102 || (href.charCodeAt(8) | 32) === 102) &&
		GSTATIC_FONT_RE.test(href)
	) {
		return true;
	}
	return false;
}

const EMPTY_BYTES = new Uint8Array(0);

function upperMethod(m: string | undefined): string {
	if (m === undefined) return 'GET';
	if (
		m === 'GET' ||
		m === 'POST' ||
		m === 'HEAD' ||
		m === 'PUT' ||
		m === 'DELETE' ||
		m === 'OPTIONS' ||
		m === 'PATCH'
	)
		return m;
	if (m === 'get') return 'GET';
	if (m === 'post') return 'POST';
	if (m === 'head') return 'HEAD';
	return m.toUpperCase();
}

function isGetMethod(m: string): boolean {
	if (m === 'GET') return true;
	if (m.length !== 3) return false;
	return (
		(m.charCodeAt(0) | 32) === 103 &&
		(m.charCodeAt(1) | 32) === 101 &&
		(m.charCodeAt(2) | 32) === 116
	);
}

function isPostMethod(m: string): boolean {
	if (m === 'POST') return true;
	if (m.length !== 4) return false;
	return (
		(m.charCodeAt(0) | 32) === 112 &&
		(m.charCodeAt(1) | 32) === 111 &&
		(m.charCodeAt(2) | 32) === 115 &&
		(m.charCodeAt(3) | 32) === 116
	);
}

function eqAsciiLower(a: string, lower: string): boolean {
	if (a === lower) return true;
	const len = lower.length;
	if (a.length !== len) return false;
	for (let i = 0; i < len; i++) {
		const lc = lower.charCodeAt(i);
		const ac = a.charCodeAt(i);
		if (ac !== lc && !(lc >= 97 && lc <= 122 && (ac | 32) === lc)) return false;
	}
	return true;
}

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

function isSetCookieHeader(k: string): boolean {
	return (
		k.length === 10 &&
		(k === 'set-cookie' ||
			((k.charCodeAt(0) | 32) === 115 &&
				(k.charCodeAt(1) | 32) === 101 &&
				(k.charCodeAt(2) | 32) === 116 &&
				k.charCodeAt(3) === 45 &&
				(k.charCodeAt(4) | 32) === 99 &&
				(k.charCodeAt(5) | 32) === 111 &&
				(k.charCodeAt(6) | 32) === 111 &&
				(k.charCodeAt(7) | 32) === 107 &&
				(k.charCodeAt(8) | 32) === 105 &&
				(k.charCodeAt(9) | 32) === 101))
	);
}
const ACCEPT_LANG_Q = ['', ';q=0.9', ';q=0.8', ';q=0.7', ';q=0.6', ';q=0.5'];

export type {
	WorkerDialogHandler as SyncDialogHandler,
	WorkerDialogRequest as SyncDialogRequest,
};

export type RenderMode = 'shadow' | 'iframe';

/** Default mode for normal STomp browsing frames (`'iframe'`); opt into `'shadow'` via config or `?engine=shadow`. */
export const DEFAULT_RENDER_MODE: RenderMode = 'iframe';

/** Ad replacement defaults to closed ShadowRoot rendering backed by a Web Worker. */
export const DEFAULT_AD_RENDER_MODE: RenderMode = 'shadow';

export type ShadowWebSocketConnector = (
	url: string,
	protocols: string[],
	requestHeaders: [string, string][],
	onopen: (protocol: string, extensions: string) => void,
	onmessage: (data: string | ArrayBuffer | Blob | Uint8Array) => void,
	onclose: (code: number, reason: string) => void,
	onerror: (error: string) => void,
) => [
	(data: string | ArrayBuffer | ArrayBufferView | Uint8Array | Blob) => void,
	(code?: number, reason?: string) => void,
];

export interface ShadowHostUserAgentBrand {
	brand: string;
	version: string;
}

export interface ShadowHostUserAgentData {
	brands?: readonly ShadowHostUserAgentBrand[];
	mobile?: boolean;
	platform?: string;
	architecture?: string;
	bitness?: string;
	formFactors?: readonly string[];
	fullVersionList?: readonly ShadowHostUserAgentBrand[];
	model?: string;
	platformVersion?: string;
	uaFullVersion?: string;
	wow64?: boolean;
}

export interface ShadowHostEnv {
	userAgent?: string;
	language?: string;
	languages?: readonly string[];
	platform?: string;
	hardwareConcurrency?: number;
	deviceMemory?: number;
	maxTouchPoints?: number;
	devicePixelRatio?: number;
	screen?: HostScreenMetadata;
	colorScheme?: 'light' | 'dark';
	reducedMotion?: 'no-preference' | 'reduce';
	forcedColors?: 'none' | 'active';
	prefersContrast?: 'no-preference' | 'more' | 'less' | 'custom';
	prefersReducedTransparency?: 'no-preference' | 'reduce';
	reducedTransparency?: 'no-preference' | 'reduce';
	invertedColors?: 'none' | 'inverted';
	colorGamut?: 'srgb' | 'p3' | 'rec2020';
	hover?: 'hover' | 'none';
	anyHover?: 'hover' | 'none';
	pointer?: 'fine' | 'coarse' | 'none';
	anyPointer?: 'fine' | 'coarse' | 'none';
	userAgentData?: ShadowHostUserAgentData;
	timeZone?: string;
	hostMseCodecs?: Record<string, boolean>;
}

const HOST_MSE_PROBE_MIMES = [
	'video/mp4; codecs="avc1.42E01E"',
	'video/mp4; codecs="avc1.4d401e"',
	'video/mp4; codecs="avc1.640028"',
	'video/mp4; codecs="av01.0.04M.08"',
	'video/mp4; codecs="av01.0.08M.08"',
	'video/mp4; codecs="vp09.00.10.08"',
	'video/webm; codecs="vp9"',
	'video/webm; codecs="vp8"',
	'video/webm; codecs="vp09.00.10.08"',
	'video/webm; codecs="av01.0.04M.08"',
	'audio/mp4; codecs="mp4a.40.2"',
	'audio/webm; codecs="opus"',
	'audio/webm; codecs="vorbis"',
] as const;

let cachedHostMseCodecs: Record<string, boolean> | null | undefined;

function probeHostMseCodecs(): Record<string, boolean> | undefined {
	if (cachedHostMseCodecs !== undefined) {
		return cachedHostMseCodecs ?? undefined;
	}
	const ms = (
		globalThis as {
			MediaSource?: { isTypeSupported?: (mime: string) => boolean };
		}
	).MediaSource;
	if (!ms || typeof ms.isTypeSupported !== 'function') {
		cachedHostMseCodecs = null;
		return undefined;
	}
	const map: Record<string, boolean> = {};
	for (let i = 0; i < HOST_MSE_PROBE_MIMES.length; i++) {
		const mime = HOST_MSE_PROBE_MIMES[i];
		try {
			map[mime] = Boolean(ms.isTypeSupported(mime));
		} catch {
			map[mime] = false;
		}
	}
	cachedHostMseCodecs = map;
	return map;
}

export interface ShadowOpenerHooks {
	onClose?: () => void;
	onFocus?: () => void;
	onNavigate?: (url: string) => void;
}
export interface ShadowFrameWireStats {
	framesSent: number;
	framesReceived: number;
	wireBytesSent: number;
	wireBytesReceived: number;
}

export interface ShadowFrameChildRecord {
	nodeId: number;
	tabId: string;
	origin: string;
	src: string;
	name: string;
	viewport: ViewportHost;
	runtime: VdomWorkerRuntime | null;
	handle: WorkerTabHandle | null;
	dispose: () => void;
}

export interface ShadowNavigateInit {
	method?: string;
	body?: string;
	headers?: Record<string, string>;
	userInitiated?: boolean;
	childFrame?: boolean;
	signal?: AbortSignal;
}

export interface ShadowHistoryStack {
	readonly entries: readonly string[];
	readonly index: number;
	readonly canGoBack: boolean;
	readonly canGoForward: boolean;
	back(): Promise<void>;
	forward(): Promise<void>;
	reload(): Promise<void>;
}

export interface ShadowFrameOptions {
	/** Logical tab id (auto-generated when omitted). */
	tabId?: string;
	/** Initial virtual page URL (default 'about:blank'). */
	url?: string;
	/** Optional shared WorkerPool; an internal pool is created when omitted. */
	pool?: WorkerPool;
	/** Worker isolation policy: `'site'` shares per schemeful site; `'ad'` forces a dedicated isolated worker. */
	isolation?: WorkerIsolationMode;
	/** Force a dedicated worker slot even when sharing a WorkerPool. */
	dedicated?: boolean;
	/** Optional URL of the compiled `vdomWorker.js` bundle for real Web Workers. */
	workerUrl?: string;
	/** Optional remote WebSocket worker endpoint (for example `/_rw` through holyWisp). */
	remoteWorkerUrl?: string;
	/** Called when execution migrates between the remote worker and a local browser worker. */
	onExecutionMigrated?: (info: {
		reason: string;
		url: string;
		elapsedMs: number;
		direction?: 'to-browser' | 'to-remote';
	}) => void;
	/** Force in-process VdomWorkerRuntime instead of spawning a Web Worker. */
	inProcess?: boolean;
	/** Custom document implementation for headless/Node hosts. */
	hostDocument?: HostDocumentLike;
	/** URL resolver passed into ViewportHost / ScopedCSS. */
	resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	/** Optional HTML loader for `navigate(url, init)` and virtualized `<iframe src="...">`. */
	fetchHtml?: (
		url: string,
		init?: ShadowNavigateInit,
	) => Promise<string | { html: string; url?: string; cookies?: string }>;
	/** Optional subresource loader for external `<script src>`, `<link rel="stylesheet">`, and guest `fetch()`. */
	fetchResource?: VdomResourceLoader;
	/** Optional binary subresource loader preserving raw bytes, status, and headers for guest `fetch()`. */
	fetchBinaryResource?: WorkerBinaryFetchFn;
	/** Optional WebSocket connector used by guest `new WebSocket(...)` inside the virtual realm. */
	connectWebSocket?: ShadowWebSocketConnector;
	/** Optional raw Wisp TCP stream opener used to adopt `ENTRY_WS_HANDOFF` live sockets. */
	openTcpStream?: OpenTcpStreamFn;
	/** Called when the guest triggers navigation (e.g. `<a href>` click, `<form>` submit, `location.href`). */
	onNavigate?: (
		url: string,
		info?: {
			method?: string;
			body?: string | null;
			contentType?: string;
			target?: string;
			tabId?: string;
		},
	) => void;
	/** Optional host bridge global name exposed inside the guest realm (`window[frameBridge](payload)`). */
	frameBridge?: string;
	/** Called when the guest calls `window[frameBridge](payload)` or `window.top.postMessage(data, targetOrigin)` on a top-level ShadowFrame. */
	onFrameMessage?: (data: unknown, targetOrigin?: string) => void;
	/** Called when the guest invokes `window.open(url, target, features)`. */
	onOpen?: (req: WorkerOpenRequest) => void;
	/** Called when `document.title` or `<title>` changes. */
	onTitleChange?: (title: string) => void;
	/** Called when the page's declared favicon (`<link rel="icon">`) changes. */
	onIconChange?: (iconUrl: string | null) => void;
	/** Called when the page's `<meta name="theme-color">` changes. */
	onThemeColorChange?: (themeColor: string | null) => void;
	/** Called when the active page URL changes (navigation or History API). */
	onUrlChange?: (url: string, meta?: { replace?: boolean }) => void;
	/** Optional adblock lookup returning cosmetic CSS selectors and pre-page scriptlets. */
	getAdblockPage?: (url: string) => Promise<{
		hide?: string[];
		procedural?: string[];
		script?: string;
		exceptions?: string[];
		generichide?: boolean;
	} | null>;
	/** Optional adblock lookup returning generic cosmetic selectors for seen classes/IDs. */
	getAdblockClassIds?: (
		classes: string[],
		ids: string[],
		exceptions: string[],
	) => Promise<string[]>;
	/** Called when navigation or document loading begins/finishes. */
	onLoadStateChange?: (loading: boolean) => void;
	/** Called when `document.cookie` is mutated inside the virtual realm. */
	onCookieChange?: (cookie: string, rawCookie?: string) => void;
	/** Called when an ad slot element is discovered in the virtual DOM. */
	onAdSlot?: (slot: unknown) => void;
	/** Called before navigation starts (with whether user-initiated from address bar). */
	onWillNavigate?: (url: string, userInitiated: boolean) => void;
	/** Called when `dispose()` tears down this ShadowFrame. */
	onDispose?: () => void;
	/** Initial `document.cookie` string seeded into the virtual realm. */
	initialCookies?: string;
	/** Namespace CSS custom properties inside the ShadowRoot (default true). */
	namespaceCustomProps?: boolean;
	/** Scope viewport units (`vw`/`vh`) to container query units (`cqw`/`cqh`) (default true). */
	scopeViewportUnits?: boolean;
	/** Called when the worker emits a console / error notification. */
	onError?: (error: Error) => void;
	/** Called when guest script invokes synchronous `alert()`, `confirm()`, or `prompt()`. */
	onDialog?: WorkerDialogHandler;
	/** Called when a virtualized child frame is mounted as a nested ShadowRoot. */
	onChildFrame?: (child: ShadowFrameChildRecord) => void;
	/** Called when a clamped UI interaction hits the closed ShadowRoot boundary. */
	onHostInteract?: (event: HostInteractEvent) => void;
	/** Optional explicit host environment metadata forwarded into `WIRE_OP.INIT`. */
	hostEnv?: ShadowHostEnv;
	/** Request server-rendered `PAINT_FRAME` video/bitmap frames in `WIRE_OP.INIT` (default false). */
	paintFrames?: boolean;
	/** Preferred `PAINT_FRAME` codec requested from the remote worker (default `'h264'`). */
	paintFrameCodec?: 'h264' | 'png' | 'zlib' | 'raw';
	/** Target frame rate for server-rendered `PAINT_FRAME` stream (default 30, max 60). */
	paintFrameFps?: number;
	/** Target bitrate in bps for H.264 `PAINT_FRAME` encoding (default 2,000,000). */
	paintFrameBitrate?: number;
	/** Optional handler for Chrome Web Store APIs (`chrome.webstorePrivate`, `chrome.management`) in Worker mode. */
	onWebStoreApi?: (
		area: 'webstorePrivate' | 'management',
		call: string,
		args: unknown[],
	) => Promise<{ value?: unknown; error?: string; result?: unknown }>;
	/**
	 * Optional STomp Edge Page Bundler client or config. When enabled,
	 * `navigate()` attempts a single-request obscured Page Bundle fetch
	 * (sending cached 64-bit URL hashes), hydrates streamed CSS/JS/Font/Icon
	 * entries into `assetBlobCache`, `ViewportHost.resolvedBlobUrls`, and
	 * worker preloaded caches, and falls back transparently to `fetchHtml`
	 * on 404/error.
	 */
	edgeBundle?:
		EdgeBundleClient | (EdgeBundleClientOptions & { enabled?: boolean });
	/** Optional reader returning the HTTP `Cookie` header (including HttpOnly) for a target URL. */
	getRequestCookies?: (url: string) => Promise<string> | string;
	/** Optional reader returning the JS-visible `document.cookie` string (excluding HttpOnly) for a target URL. */
	getDocumentCookies?: (url: string) => Promise<string> | string;
	/** Optional attacker-safe `Set-Cookie` handler strictly scoped to `entryUrl`. */
	onSetCookies?: (
		entryUrl: string,
		setCookies: string[],
		info: { isTopLevel: boolean; topUrl: string },
	) => Promise<void> | void;
	/** Optional reader returning the initial `localStorage` snapshot for `origin` before guest scripts run. */
	getInitialLocalStorage?: (
		origin: string,
	) => Record<string, string> | undefined;
	/** Optional observer notified whenever guest `localStorage` mutates in the worker. */
	onLocalStorageChange?: (
		origin: string,
		key: string | null,
		value: string | null,
	) => void;
}

interface PreloadedEdgeResource {
	status: number;
	url: string;
	contentType: string;
	headers: Array<[string, string]>;
	body: Uint8Array | null;
	text?: string;
	blobUrl?: string;
	pendingBodyRead?: Promise<Uint8Array | null>;
	entryType: number;
}

const MAX_PRELOADED_EDGE_RESOURCES = 1024;
const MAX_PRELOADED_EDGE_BYTES = 64 * 1024 * 1024;
const MAX_PRELOADED_CSS_TEXT_BYTES = 256 * 1024;
const MAX_ACTIVE_BLOB_URLS = 1024;
export const EDGE_BUNDLE_MANIFEST_WAIT_MS = 60;
export const EDGE_BUNDLE_RESOURCE_WAIT_CAP_MS = 350;
export const EDGE_BUNDLE_HTML_HEDGE_MS = 1200;
const edgeTextDecoder = new TextDecoder();

function normalizeEdgeBundleUrl(rawUrl: string, baseUrl?: string): string {
	const trimmed = String(rawUrl ?? '').trim();
	if (!trimmed) return '';
	const fast = fastHttpStripHash(trimmed);
	if (fast !== null) return fast;
	try {
		const parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
		parsed.hash = '';
		return parsed.href;
	} catch {
		const hashIdx = trimmed.indexOf('#');
		return hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
	}
}

export function resolveMaxConcurrentAssetFetches(): number {
	const cores =
		typeof navigator !== 'undefined' &&
		typeof navigator.hardwareConcurrency === 'number' &&
		navigator.hardwareConcurrency > 0
			? Math.floor(navigator.hardwareConcurrency)
			: 4;
	return Math.max(24, Math.min(64, cores * 4));
}
const ASSET_FETCH_TIMEOUT_MS = 20_000;
const RESOURCE_FETCH_TIMEOUT_MS = 20_000;
const STREAM_IDLE_READ_TIMEOUT_MS = 30_000;

function unrefTimerIfPossible(timer: ReturnType<typeof setTimeout>): void {
	if (
		typeof timer === 'object' &&
		timer !== null &&
		typeof (timer as { unref?: () => void }).unref === 'function'
	) {
		(timer as { unref: () => void }).unref();
	}
}

function createLinkedAbortTimeout(
	parentSignal: AbortSignal | undefined,
	timeoutMs: number,
): {
	controller: AbortController;
	timedOut: () => boolean;
	cleanup: () => void;
} {
	const controller = new AbortController();
	let isTimedOut = false;
	const onParentAbort = () => {
		try {
			controller.abort();
		} catch {
			// Ignore abort listener errors.
		}
	};
	if (parentSignal) {
		if (parentSignal.aborted) {
			onParentAbort();
		} else {
			parentSignal.addEventListener('abort', onParentAbort, { once: true });
		}
	}
	const timer = setTimeout(() => {
		isTimedOut = true;
		try {
			controller.abort();
		} catch {
			// Ignore abort listener errors.
		}
	}, timeoutMs);
	unrefTimerIfPossible(timer);
	return {
		controller,
		timedOut: () => isTimedOut,
		cleanup: () => {
			clearTimeout(timer);
			if (parentSignal) {
				parentSignal.removeEventListener('abort', onParentAbort);
			}
		},
	};
}

function raceWithAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal,
	reasonFn: () => string,
): Promise<T> {
	if (signal.aborted) {
		return Promise.reject(new Error(reasonFn()));
	}
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			reject(new Error(reasonFn()));
		};
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(val) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener('abort', onAbort);
				resolve(val);
			},
			(err) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener('abort', onAbort);
				reject(err);
			},
		);
	});
}
const WORKER_HEARTBEAT_INTERVAL_MS = 5_000;
const WORKER_HEARTBEAT_TIMEOUT_MS = 30_000;
const IMAGE_ASSET_DEST_RE =
	/\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|cur|tiff?)(?:[?#]|$)|^https?:\/\/(?:yt3\.ggpht\.com|yt3\.googleusercontent\.com|i\d*\.ytimg\.com|lh\d+\.googleusercontent\.com|encrypted-tbn\d*\.gstatic\.com|pbs\.twimg\.com|abs\.twimg\.com|avatars\.githubusercontent\.com|secure\.gravatar\.com|www\.gravatar\.com)\//i;

function mergeCookiePairs(
	existing: string,
	incoming: readonly string[],
): string {
	const map = new Map<string, string>();
	const addPair = (raw: string): void => {
		const trimmed = raw.trim();
		if (!trimmed) return;
		const eqIdx = trimmed.indexOf('=');
		if (eqIdx <= 0) return;
		const name = trimmed.slice(0, eqIdx).trim();
		if (!name) return;
		map.set(name, `${name}=${trimmed.slice(eqIdx + 1)}`);
	};
	if (existing) {
		const len = existing.length;
		let start = 0;
		while (start <= len) {
			const semi = existing.indexOf(';', start);
			const end = semi === -1 ? len : semi;
			addPair(existing.slice(start, end));
			if (semi === -1) break;
			start = semi + 1;
		}
	}
	for (let i = 0; i < incoming.length; i++) {
		addPair(incoming[i]);
	}
	let out = '';
	for (const v of map.values()) {
		out = out ? `${out}; ${v}` : v;
	}
	return out;
}

const HIGH_PRIORITY_ASSET_RE =
	/(?:\.(?:woff2?|ttf|otf|eot|css|svg|ico)(?:[?#]|$)|^https?:\/\/fonts\.g(?:static|oogleapis)\.com\/)/i;

const GENERIC_MIME_RE =
	/^(?:application\/octet-stream|binary\/octet-stream|text\/plain)(?:\s*;|$)/i;

function stripQueryAndHash(url: string): string {
	const q = url.indexOf('?');
	const h = url.indexOf('#');
	if (q === -1 && h === -1) return url;
	const end = q === -1 ? h : h === -1 ? q : q < h ? q : h;
	return url.slice(0, end);
}

function inferAssetMimeType(url: string, rawContentType: string): string {
	const trimmed = rawContentType.trim();
	if (trimmed && !GENERIC_MIME_RE.test(trimmed)) {
		return trimmed;
	}
	const q = url.indexOf('?');
	const h = url.indexOf('#');
	const end =
		q === -1 ? (h === -1 ? url.length : h) : h === -1 ? q : q < h ? q : h;
	if (end < 4) return trimmed;
	const dot = url.lastIndexOf('.', end - 1);
	if (dot < 0) return trimmed;
	const extLen = end - dot;
	if (extLen < 4 || extLen > 6) return trimmed;
	const ext = url.slice(dot, end);
	switch (ext) {
		case '.woff2':
			return 'font/woff2';
		case '.woff':
			return 'font/woff';
		case '.ttf':
			return 'font/ttf';
		case '.otf':
			return 'font/otf';
		case '.eot':
			return 'application/vnd.ms-fontobject';
		case '.svg':
			return 'image/svg+xml';
		case '.png':
			return 'image/png';
		case '.webp':
			return 'image/webp';
		case '.jpg':
		case '.jpeg':
			return 'image/jpeg';
		case '.gif':
			return 'image/gif';
		case '.ico':
			return 'image/x-icon';
		case '.avif':
			return 'image/avif';
		default: {
			switch (ext.toLowerCase()) {
				case '.woff2':
					return 'font/woff2';
				case '.woff':
					return 'font/woff';
				case '.ttf':
					return 'font/ttf';
				case '.otf':
					return 'font/otf';
				case '.eot':
					return 'application/vnd.ms-fontobject';
				case '.svg':
					return 'image/svg+xml';
				case '.png':
					return 'image/png';
				case '.webp':
					return 'image/webp';
				case '.jpg':
				case '.jpeg':
					return 'image/jpeg';
				case '.gif':
					return 'image/gif';
				case '.ico':
					return 'image/x-icon';
				case '.avif':
					return 'image/avif';
				default:
					return trimmed;
			}
		}
	}
}

function escapeErrorHtml(value: string): string {
	let out = '';
	let last = 0;
	for (let i = 0; i < value.length; i++) {
		const c = value.charCodeAt(i);
		let esc: string;
		if (c === 38) esc = '&amp;';
		else if (c === 60) esc = '&lt;';
		else if (c === 62) esc = '&gt;';
		else if (c === 34) esc = '&quot;';
		else continue;
		out += value.slice(last, i) + esc;
		last = i + 1;
	}
	if (last === 0) return value;
	return last < value.length ? out + value.slice(last) : out;
}

export function buildShadowNavigationErrorHtml(
	url: string,
	message: string,
	extraSites?: Iterable<string>,
): string {
	const safeUrl = escapeErrorHtml(url);
	const safeMsg = escapeErrorHtml(message || 'Unable to load this page.');
	const suggestion = suggestUrlTypo(
		url,
		extraSites ? { extraSites } : undefined,
	);
	const safeSuggestionUrl = suggestion ? escapeErrorHtml(suggestion.url) : '';
	const suggestHtml = suggestion
		? `<p class="suggest"><a href="${safeSuggestionUrl}">Did you mean ${safeSuggestionUrl}?</a></p>`
		: '';
	return `<!doctype html><html><head><meta charset="utf-8"><title>Page failed to load</title><style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;padding:0;width:100%;height:auto;min-height:100%;max-width:100%;overflow-x:hidden}body{padding:48px 24px;font-family:system-ui,-apple-system,sans-serif;background:#111318;color:#e6e8ee;display:flex;justify-content:center;align-items:flex-start}main{max-width:560px;width:100%}h1{font-size:20px;margin:0 0 12px}p{font-size:14px;line-height:1.5;color:#a5adbe;overflow-wrap:anywhere;word-break:break-word}.suggest{margin:16px 0 0}.suggest a{display:inline-flex;align-items:center;gap:6px;padding:10px 14px;border-radius:8px;background:#1c2d42;border:1px solid #355880;color:#8cc8ff;font-size:14px;font-weight:600;text-decoration:none;overflow-wrap:anywhere;word-break:break-word}.suggest a:hover{background:#243a54;color:#b8ddff}code{display:block;margin-top:16px;padding:12px;border-radius:8px;background:#1b1f29;color:#ff8a80;font-size:13px;overflow-wrap:anywhere;word-break:break-word;white-space:pre-wrap}</style></head><body><main><h1>This site can't be reached</h1><p>${safeUrl}</p>${suggestHtml}<code>${safeMsg}</code></main></body></html>`;
}

let shadowFrameSeq = 0;

function nextShadowTabId(): string {
	shadowFrameSeq += 1;
	return `stomp-shadow-${shadowFrameSeq}`;
}

const MAX_EDGE_BUNDLE_REDIRECTS = 10;

const JS_URL_PREFIX = 'javascript:';

function isJavascriptUrl(raw: string): boolean {
	if (!raw) return false;
	let matched = 0;
	const len = raw.length;
	for (let i = 0; i < len; i++) {
		const c = raw.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) continue;
		if (matched === 0) {
			if (c === 0x20 || c === 0xa0) continue;
			if (c > 0x7f && raw[i].trimStart() === '') continue;
		}
		if ((c | 32) !== JS_URL_PREFIX.charCodeAt(matched)) return false;
		matched += 1;
		if (matched === 11) return true;
	}
	return false;
}

/**
 * Inserts adblock scriptlets before page scripts so engines can prune inline
 * player/ad bootstrap payloads (e.g. YouTube ytInitialPlayerResponse) before
 * the page executes.
 */
const BCP47_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const UNDERSCORE_RE = /_/g;
const stripQuotes = (s: string): string => {
	let idx = s.indexOf('"');
	if (idx === -1) return s;
	let out = '';
	let last = 0;
	while (idx !== -1) {
		out += s.slice(last, idx);
		last = idx + 1;
		idx = s.indexOf('"', last);
	}
	return out + s.slice(last);
};

function injectAdblockScript(html: string, script: string): string {
	const trimmed = script.trim();
	if (!trimmed) return html;
	// Guard YouTube's replaceNodeText scriptlet when window.ytcfg is not yet
	// initialized during early <head> execution so it never throws
	// "Cannot read properties of undefined (reading 'data_')".
	const nullSafe = trimmed.includes('window.ytcfg.data_')
		? trimmed
				.replace(
					/const e=window\.ytcfg\.data_\.INNERTUBE_CONTEXT\.client\.userAgent;/g,
					'const e=window.ytcfg?.data_?.INNERTUBE_CONTEXT?.client?.userAgent;',
				)
				.replace(
					/window\.ytcfg\.data_\.INNERTUBE_CONTEXT\.client\.userAgent=([^;,}]+)/g,
					'if(window.ytcfg?.data_?.INNERTUBE_CONTEXT?.client)window.ytcfg.data_.INNERTUBE_CONTEXT.client.userAgent=$1',
				)
		: trimmed;
	let safe = nullSafe;
	let close = nullSafe.indexOf('</');
	if (close !== -1) {
		const nLen = nullSafe.length;
		let buf = '';
		let last = 0;
		while (close !== -1 && close + 8 <= nLen) {
			if (
				(nullSafe.charCodeAt(close + 2) | 32) === 115 &&
				(nullSafe.charCodeAt(close + 3) | 32) === 99 &&
				(nullSafe.charCodeAt(close + 4) | 32) === 114 &&
				(nullSafe.charCodeAt(close + 5) | 32) === 105 &&
				(nullSafe.charCodeAt(close + 6) | 32) === 112 &&
				(nullSafe.charCodeAt(close + 7) | 32) === 116
			) {
				buf += nullSafe.slice(last, close) + '<\\/script';
				last = close + 8;
				close = nullSafe.indexOf('</', last);
			} else {
				close = nullSafe.indexOf('</', close + 2);
			}
		}
		if (last !== 0) safe = buf + nullSafe.slice(last);
	}
	const tag = `<script data-stomp-adblock="1">(() => {\n${safe}\n})();</script>`;
	const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
	if (headMatch) {
		const idx = headMatch.index + headMatch[0].length;
		return `${html.slice(0, idx)}${tag}${html.slice(idx)}`;
	}
	const htmlMatch = /<html(?:\s[^>]*)?>/i.exec(html);
	if (htmlMatch) {
		const idx = htmlMatch.index + htmlMatch[0].length;
		return `${html.slice(0, idx)}${tag}${html.slice(idx)}`;
	}
	return `${tag}${html}`;
}

function isHttpUrl(s: string): boolean {
	if (s.length < 5) return false;
	if (
		(s.charCodeAt(0) | 32) !== 104 ||
		(s.charCodeAt(1) | 32) !== 116 ||
		(s.charCodeAt(2) | 32) !== 116 ||
		(s.charCodeAt(3) | 32) !== 112
	) {
		return false;
	}
	const c4 = s.charCodeAt(4);
	if (c4 === 58) return true;
	return s.length >= 6 && (c4 | 32) === 115 && s.charCodeAt(5) === 58;
}

function isAboutUrl(s: string): boolean {
	return (
		s.length >= 6 &&
		s.charCodeAt(5) === 58 &&
		(s.charCodeAt(0) | 32) === 97 &&
		(s.charCodeAt(1) | 32) === 98 &&
		(s.charCodeAt(2) | 32) === 111 &&
		(s.charCodeAt(3) | 32) === 117 &&
		(s.charCodeAt(4) | 32) === 116
	);
}

function hasKnownNavScheme(s: string): boolean {
	if (s.length < 5) return false;
	const c0 = s.charCodeAt(0) | 32;
	if (c0 === 104) return isHttpUrl(s);
	if (c0 === 97) return isAboutUrl(s);
	if (c0 === 100) {
		return (
			s.charCodeAt(4) === 58 &&
			(s.charCodeAt(1) | 32) === 97 &&
			(s.charCodeAt(2) | 32) === 116 &&
			(s.charCodeAt(3) | 32) === 97
		);
	}
	if (c0 === 98) {
		return (
			s.charCodeAt(4) === 58 &&
			(s.charCodeAt(1) | 32) === 108 &&
			(s.charCodeAt(2) | 32) === 111 &&
			(s.charCodeAt(3) | 32) === 98
		);
	}
	if (c0 === 106) {
		return (
			s.length >= 11 &&
			s.charCodeAt(10) === 58 &&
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
	return false;
}

function isSignedIntDigits(value: string): boolean {
	const len = value.length;
	if (len === 0) return false;
	let i = value.charCodeAt(0) === 45 ? 1 : 0;
	if (i >= len) return false;
	for (; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

function isWordChar(c: number): boolean {
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 95
	);
}

function normalizeUserAgentString(ua: string): string {
	let idx = ua.indexOf('HeadlessChrome/');
	if (idx === -1) return ua;
	let out = '';
	let last = 0;
	while (idx !== -1) {
		if (idx === 0 || !isWordChar(ua.charCodeAt(idx - 1))) {
			out += ua.slice(last, idx) + 'Chrome/';
			last = idx + 15;
			idx = ua.indexOf('HeadlessChrome/', last);
		} else {
			idx = ua.indexOf('HeadlessChrome/', idx + 1);
		}
	}
	return last === 0 ? ua : out + ua.slice(last);
}

function originOf(url: string): string {
	const fast = fastCanonicalOrigin(url);
	if (fast !== null) return fast;
	try {
		const parsed = new URL(url);
		return parsed.origin === 'null' ? 'null' : parsed.origin;
	} catch {
		return 'null';
	}
}

const dialogEncoder = new TextEncoder();

function encodeDialogAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len === 0) return EMPTY_BYTES;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return dialogEncoder.encode(text);
			out[i] = c;
		}
		return out;
	}
	return dialogEncoder.encode(text);
}

function writeAsciiOrEncodeInto(
	text: string,
	payload: Uint8Array,
	exactFit: boolean,
): number {
	const len = text.length;
	const cap = payload.byteLength;
	if (exactFit && len > cap) return -1;
	const limit = exactFit ? len : Math.min(len, cap);
	for (let i = 0; i < limit; i++) {
		const c = text.charCodeAt(i);
		if (c >= 0x80) {
			const res = dialogEncoder.encodeInto(text, payload);
			if (exactFit && res.read !== len) return -1;
			return res.written;
		}
		payload[i] = c;
	}
	return limit;
}

const SHADOW_COOKIE_DATE_CACHE_MAX = 256;
const shadowCookieDateCache = new Map<string, number>();

function isExplicitUtcDate(raw: string): boolean {
	const len = raw.length;
	if (len < 10 || len > 64) return false;
	const c1 = raw.charCodeAt(len - 1) | 32;
	if (c1 === 122) return true;
	const c2 = raw.charCodeAt(len - 2) | 32;
	const c3 = raw.charCodeAt(len - 3) | 32;
	return (
		(c3 === 103 && c2 === 109 && c1 === 116) ||
		(c3 === 117 && c2 === 116 && c1 === 99)
	);
}

function parseShadowCookieDateCached(raw: string): number {
	if (!isExplicitUtcDate(raw)) return Date.parse(raw);
	const hit = shadowCookieDateCache.get(raw);
	if (hit !== undefined) return hit;
	const parsed = Date.parse(raw);
	if (shadowCookieDateCache.size >= SHADOW_COOKIE_DATE_CACHE_MAX) {
		const oldest = shadowCookieDateCache.keys().next().value;
		if (oldest !== undefined) shadowCookieDateCache.delete(oldest);
	}
	shadowCookieDateCache.set(raw, parsed);
	return parsed;
}

interface HostNavigatorUADataLike {
	brands?: ReadonlyArray<{ brand: string; version: string }>;
	mobile?: boolean;
	platform?: string;
	getHighEntropyValues?: (
		hints: readonly string[],
	) => Promise<Record<string, unknown>>;
}

const HIGH_ENTROPY_UA_HINTS = [
	'architecture',
	'bitness',
	'formFactors',
	'fullVersionList',
	'model',
	'platformVersion',
	'uaFullVersion',
	'wow64',
] as const;

function sanitizeBrandList(
	raw: unknown,
): ShadowHostUserAgentBrand[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: ShadowHostUserAgentBrand[] = [];
	for (const item of raw) {
		if (
			item &&
			typeof item === 'object' &&
			typeof (item as { brand?: unknown }).brand === 'string' &&
			typeof (item as { version?: unknown }).version === 'string'
		) {
			out.push({
				brand:
					(item as { brand: string }).brand === 'HeadlessChrome'
						? 'Google Chrome'
						: (item as { brand: string }).brand,
				version: (item as { version: string }).version,
			});
		}
	}
	return out.length > 0 ? out : undefined;
}

function cloneUserAgentData(
	raw: ShadowHostUserAgentData | HostNavigatorUADataLike | undefined,
): ShadowHostUserAgentData | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const rec = raw as ShadowHostUserAgentData;
	const out: ShadowHostUserAgentData = {};
	const brands = sanitizeBrandList(rec.brands);
	if (brands) out.brands = brands;
	if (typeof rec.mobile === 'boolean') out.mobile = rec.mobile;
	if (typeof rec.platform === 'string' && rec.platform) {
		out.platform = rec.platform;
	}
	if (typeof rec.architecture === 'string') out.architecture = rec.architecture;
	if (typeof rec.bitness === 'string') out.bitness = rec.bitness;
	if (Array.isArray(rec.formFactors)) {
		const rawFF = rec.formFactors;
		const ff = new Array<string>(rawFF.length);
		for (let i = 0; i < rawFF.length; i++) {
			const f = rawFF[i];
			ff[i] = typeof f === 'string' ? f : String(f);
		}
		out.formFactors = ff;
	}
	const fullVersionList = sanitizeBrandList(rec.fullVersionList);
	if (fullVersionList) out.fullVersionList = fullVersionList;
	if (typeof rec.model === 'string') out.model = rec.model;
	if (typeof rec.platformVersion === 'string') {
		out.platformVersion = rec.platformVersion;
	}
	if (typeof rec.uaFullVersion === 'string') {
		out.uaFullVersion = rec.uaFullVersion;
	}
	if (typeof rec.wow64 === 'boolean') out.wow64 = rec.wow64;
	return hasOwnKey(out) ? out : undefined;
}

function hasOwnKey(obj: object): boolean {
	for (const k in obj) {
		if (Object.prototype.hasOwnProperty.call(obj, k)) return true;
	}
	return false;
}

function hostMatchMediaQuery(query: string): boolean {
	if (typeof globalThis.matchMedia !== 'function') return false;
	try {
		return Boolean(globalThis.matchMedia(query)?.matches);
	} catch {
		return false;
	}
}

function collectHostMediaPrefs(
	override?: ShadowHostEnv,
): Partial<ShadowHostEnv> {
	const out: Partial<ShadowHostEnv> = {};
	const hasMatchMedia = typeof globalThis.matchMedia === 'function';
	if (override?.colorScheme === 'dark' || override?.colorScheme === 'light') {
		out.colorScheme = override.colorScheme;
	} else if (hasMatchMedia) {
		out.colorScheme = hostMatchMediaQuery('(prefers-color-scheme: dark)')
			? 'dark'
			: 'light';
	}
	if (
		override?.reducedMotion === 'reduce' ||
		override?.reducedMotion === 'no-preference'
	) {
		out.reducedMotion = override.reducedMotion;
	} else if (hasMatchMedia) {
		out.reducedMotion = hostMatchMediaQuery('(prefers-reduced-motion: reduce)')
			? 'reduce'
			: 'no-preference';
	}
	if (
		override?.forcedColors === 'active' ||
		override?.forcedColors === 'none'
	) {
		out.forcedColors = override.forcedColors;
	} else if (hasMatchMedia) {
		out.forcedColors = hostMatchMediaQuery('(forced-colors: active)')
			? 'active'
			: 'none';
	}
	if (
		override?.prefersContrast === 'no-preference' ||
		override?.prefersContrast === 'more' ||
		override?.prefersContrast === 'less' ||
		override?.prefersContrast === 'custom'
	) {
		out.prefersContrast = override.prefersContrast;
	} else if (hasMatchMedia) {
		if (hostMatchMediaQuery('(prefers-contrast: more)')) {
			out.prefersContrast = 'more';
		} else if (hostMatchMediaQuery('(prefers-contrast: less)')) {
			out.prefersContrast = 'less';
		} else if (hostMatchMediaQuery('(prefers-contrast: custom)')) {
			out.prefersContrast = 'custom';
		} else {
			out.prefersContrast = 'no-preference';
		}
	}
	const overrideRt =
		override?.prefersReducedTransparency ?? override?.reducedTransparency;
	if (overrideRt === 'reduce' || overrideRt === 'no-preference') {
		out.prefersReducedTransparency = overrideRt;
	} else if (hasMatchMedia) {
		out.prefersReducedTransparency = hostMatchMediaQuery(
			'(prefers-reduced-transparency: reduce)',
		)
			? 'reduce'
			: 'no-preference';
	}
	if (
		override?.invertedColors === 'inverted' ||
		override?.invertedColors === 'none'
	) {
		out.invertedColors = override.invertedColors;
	} else if (hasMatchMedia) {
		out.invertedColors = hostMatchMediaQuery('(inverted-colors: inverted)')
			? 'inverted'
			: 'none';
	}
	if (
		override?.colorGamut === 'srgb' ||
		override?.colorGamut === 'p3' ||
		override?.colorGamut === 'rec2020'
	) {
		out.colorGamut = override.colorGamut;
	} else if (hasMatchMedia) {
		if (hostMatchMediaQuery('(color-gamut: rec2020)')) {
			out.colorGamut = 'rec2020';
		} else if (hostMatchMediaQuery('(color-gamut: p3)')) {
			out.colorGamut = 'p3';
		} else if (hostMatchMediaQuery('(color-gamut: srgb)')) {
			out.colorGamut = 'srgb';
		}
	}
	if (override?.hover === 'hover' || override?.hover === 'none') {
		out.hover = override.hover;
	} else if (hasMatchMedia) {
		if (hostMatchMediaQuery('(hover: hover)')) out.hover = 'hover';
		else if (hostMatchMediaQuery('(hover: none)')) out.hover = 'none';
	}
	if (override?.anyHover === 'hover' || override?.anyHover === 'none') {
		out.anyHover = override.anyHover;
	} else if (hasMatchMedia) {
		if (hostMatchMediaQuery('(any-hover: hover)')) out.anyHover = 'hover';
		else if (hostMatchMediaQuery('(any-hover: none)')) out.anyHover = 'none';
	}
	if (
		override?.pointer === 'fine' ||
		override?.pointer === 'coarse' ||
		override?.pointer === 'none'
	) {
		out.pointer = override.pointer;
	} else if (hasMatchMedia) {
		if (hostMatchMediaQuery('(pointer: fine)')) out.pointer = 'fine';
		else if (hostMatchMediaQuery('(pointer: coarse)')) out.pointer = 'coarse';
		else if (hostMatchMediaQuery('(pointer: none)')) out.pointer = 'none';
	}
	if (
		override?.anyPointer === 'fine' ||
		override?.anyPointer === 'coarse' ||
		override?.anyPointer === 'none'
	) {
		out.anyPointer = override.anyPointer;
	} else if (hasMatchMedia) {
		if (hostMatchMediaQuery('(any-pointer: fine)')) out.anyPointer = 'fine';
		else if (hostMatchMediaQuery('(any-pointer: coarse)'))
			out.anyPointer = 'coarse';
		else if (hostMatchMediaQuery('(any-pointer: none)'))
			out.anyPointer = 'none';
	}
	return out;
}

function readContainerExplicitColorScheme(
	container: HostElementLike,
): 'light' | 'dark' | null {
	try {
		const doc = (container as unknown as { ownerDocument?: Document })
			?.ownerDocument;
		const view = doc?.defaultView;
		if (!view || typeof view.getComputedStyle !== 'function') return null;
		const raw = view.getComputedStyle(
			container as unknown as Element,
		)?.colorScheme;
		if (!raw) return null;
		const csWsRe = /\s/;
		const hasSchemeToken = (tok: string): boolean => {
			const tlen = tok.length;
			let at = raw.indexOf(tok);
			while (at !== -1) {
				const b = at === 0 ? 32 : raw.charCodeAt(at - 1);
				const beforeOk =
					b === 32 ||
					(b >= 9 && b <= 13) ||
					(b > 127 && csWsRe.test(raw[at - 1]));
				const end = at + tlen;
				const a = end === raw.length ? 32 : raw.charCodeAt(end);
				const afterOk =
					a === 32 || (a >= 9 && a <= 13) || (a > 127 && csWsRe.test(raw[end]));
				if (beforeOk && afterOk) return true;
				at = raw.indexOf(tok, at + 1);
			}
			return false;
		};
		const dark = hasSchemeToken('dark');
		const light = hasSchemeToken('light');
		if (dark !== light) return dark ? 'dark' : 'light';
	} catch {
		// Ignore detached or non-DOM container errors.
	}
	return null;
}

function collectHostEnv(override?: ShadowHostEnv): ShadowHostEnv {
	const nav =
		typeof navigator !== 'undefined'
			? (navigator as unknown as {
					userAgent?: string;
					language?: string;
					languages?: readonly string[];
					platform?: string;
					hardwareConcurrency?: number;
					deviceMemory?: number;
					maxTouchPoints?: number;
					userAgentData?: HostNavigatorUADataLike;
				})
			: undefined;
	const isBrowserNav =
		typeof nav?.userAgent === 'string' &&
		nav.userAgent.length > 0 &&
		!nav.userAgent.startsWith('Node.js');
	const scr =
		typeof screen !== 'undefined'
			? (screen as unknown as HostScreenMetadata)
			: undefined;
	const out: ShadowHostEnv = {};
	const rawUserAgent =
		override?.userAgent ?? (isBrowserNav ? nav?.userAgent : undefined);
	if (typeof rawUserAgent === 'string' && rawUserAgent) {
		out.userAgent = normalizeUserAgentString(rawUserAgent);
	}
	const bcp47 = BCP47_RE;
	const normalizeLang = (lang: string) => {
		const t = lang.trim();
		return t.includes('_') ? t.replace(UNDERSCORE_RE, '-') : t;
	};
	const rawLanguage =
		override?.language ??
		(isBrowserNav && typeof nav?.language === 'string'
			? nav.language
			: undefined);
	const normalizedLang =
		typeof rawLanguage === 'string' ? normalizeLang(rawLanguage) : '';
	if (normalizedLang && bcp47.test(normalizedLang)) {
		out.language = normalizedLang;
	} else if (isBrowserNav) {
		out.language = 'en-US';
	}
	const langSource =
		override?.languages ??
		(isBrowserNav && Array.isArray(nav?.languages) && nav.languages.length > 0
			? nav.languages
			: undefined);
	if (langSource) {
		const normalizedLangs: string[] = [];
		for (let i = 0; i < langSource.length; i++) {
			const raw = langSource[i];
			const norm = normalizeLang(typeof raw === 'string' ? raw : String(raw));
			if (bcp47.test(norm)) normalizedLangs.push(norm);
		}
		if (normalizedLangs.length > 0) {
			out.languages = normalizedLangs;
		} else if (isBrowserNav) {
			out.languages = ['en-US', 'en'];
		}
	} else if (isBrowserNav) {
		out.languages = ['en-US', 'en'];
	}
	const platform =
		override?.platform ??
		(isBrowserNav && typeof nav?.platform === 'string'
			? nav.platform
			: undefined);
	if (typeof platform === 'string' && platform) out.platform = platform;
	const hardwareConcurrency =
		override?.hardwareConcurrency ??
		(isBrowserNav &&
		typeof nav?.hardwareConcurrency === 'number' &&
		nav.hardwareConcurrency > 0
			? nav.hardwareConcurrency
			: undefined);
	if (typeof hardwareConcurrency === 'number' && hardwareConcurrency > 0) {
		out.hardwareConcurrency = hardwareConcurrency;
	}
	const deviceMemory =
		override?.deviceMemory ??
		(isBrowserNav &&
		typeof nav?.deviceMemory === 'number' &&
		nav.deviceMemory > 0
			? nav.deviceMemory
			: undefined);
	if (typeof deviceMemory === 'number' && deviceMemory > 0) {
		out.deviceMemory = deviceMemory;
	}
	const maxTouchPoints =
		override?.maxTouchPoints ??
		(isBrowserNav &&
		typeof nav?.maxTouchPoints === 'number' &&
		nav.maxTouchPoints >= 0
			? nav.maxTouchPoints
			: undefined);
	if (typeof maxTouchPoints === 'number' && maxTouchPoints >= 0) {
		out.maxTouchPoints = maxTouchPoints;
	}
	const dpr =
		override?.devicePixelRatio ??
		(isBrowserNav &&
		typeof globalThis.devicePixelRatio === 'number' &&
		globalThis.devicePixelRatio > 0
			? globalThis.devicePixelRatio
			: undefined);
	if (typeof dpr === 'number' && dpr > 0) {
		out.devicePixelRatio = dpr;
	}
	const finiteOr = (v: unknown, fallback = 0): number => {
		const n = Number(v);
		return Number.isFinite(n) && n > 0 ? n : fallback;
	};
	const screenMeta =
		override?.screen ??
		(scr && typeof scr === 'object'
			? {
					width: finiteOr(scr.width),
					height: finiteOr(scr.height),
					availWidth: finiteOr(scr.availWidth),
					availHeight: finiteOr(scr.availHeight),
					colorDepth: finiteOr(scr.colorDepth, 24),
					pixelDepth: finiteOr(scr.pixelDepth, 24),
				}
			: undefined);
	if (
		screenMeta &&
		((screenMeta.width ?? 0) > 0 || (screenMeta.height ?? 0) > 0)
	) {
		out.screen = screenMeta;
	}
	Object.assign(out, collectHostMediaPrefs(override));
	const userAgentData = cloneUserAgentData(
		override?.userAgentData ?? (isBrowserNav ? nav?.userAgentData : undefined),
	);
	if (userAgentData) {
		out.userAgentData = userAgentData;
	}
	if (typeof override?.timeZone === 'string' && override.timeZone) {
		out.timeZone = override.timeZone;
	} else {
		try {
			const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
			if (typeof tz === 'string' && tz) {
				out.timeZone = tz;
			}
		} catch {
			// Ignore Intl timezone lookup errors.
		}
	}
	return out;
}

function closeBitmapSafe(bitmap: unknown): void {
	if (!bitmap || typeof bitmap !== 'object') return;
	const closeFn = (bitmap as { close?: unknown }).close;
	if (typeof closeFn === 'function') {
		try {
			(closeFn as () => void).call(bitmap);
		} catch {
			// Ignore already-closed ImageBitmap errors.
		}
	}
}

function defaultWorkerUrl(): string | undefined {
	try {
		const url =
			typeof import.meta !== 'undefined' && typeof import.meta.url === 'string'
				? import.meta.url
				: '';
		if (!url || url.startsWith('file:')) return undefined;
		return new URL('vdomWorker.js', url).href;
	} catch {
		return undefined;
	}
}

function deriveWorkerScope(workerUrl?: string): string | undefined {
	if (!workerUrl) return undefined;
	const clean = stripQueryAndHash(workerUrl);
	const slash = clean.lastIndexOf('/');
	if (slash === -1) return undefined;
	return clean.slice(0, slash + 1);
}

function allocateDialogBuffer(): SharedArrayBuffer | null {
	if (typeof SharedArrayBuffer !== 'function') return null;
	try {
		return new SharedArrayBuffer(SYNC_DIALOG_BUFFER_BYTES);
	} catch {
		return null;
	}
}

function allocateLayoutBuffer(): SharedArrayBuffer | null {
	if (typeof SharedArrayBuffer !== 'function') return null;
	try {
		return new SharedArrayBuffer(SYNC_LAYOUT_BUFFER_BYTES);
	} catch {
		return null;
	}
}

export function handleSyncLayoutBuffer(
	syncLayoutBuffer: SharedArrayBuffer,
	metrics: MeasuredNodeLayout | null,
): void {
	const ctrl = new Int32Array(syncLayoutBuffer, 0, 16);
	const payload = new Uint8Array(syncLayoutBuffer, SYNC_LAYOUT_HEADER_BYTES);
	let state: number = SYNC_LAYOUT_STATE.ERROR;
	let len = 0;
	if (metrics) {
		try {
			const written = writeAsciiOrEncodeInto(
				JSON.stringify(metrics),
				payload,
				true,
			);
			if (written >= 0) {
				len = written;
				state = SYNC_LAYOUT_STATE.READY;
			}
		} catch {
			state = SYNC_LAYOUT_STATE.ERROR;
			len = 0;
		}
	}
	Atomics.store(ctrl, SYNC_LAYOUT_IDX_LEN, len);
	Atomics.store(ctrl, SYNC_LAYOUT_IDX_STATE, state);
	Atomics.notify(ctrl, SYNC_LAYOUT_IDX_STATE, 1);
}

function invokeDialogHandler(
	req: WorkerDialogRequest,
	onDialog?: WorkerDialogHandler,
): boolean | string | null | void {
	if (onDialog) {
		return onDialog(req);
	}
	if (typeof window !== 'undefined') {
		if (req.type === 'alert' && typeof globalThis.alert === 'function') {
			globalThis.alert(req.message);
			return undefined;
		}
		if (req.type === 'confirm' && typeof globalThis.confirm === 'function') {
			return globalThis.confirm(req.message);
		}
		if (req.type === 'prompt' && typeof globalThis.prompt === 'function') {
			return globalThis.prompt(req.message, req.defaultValue);
		}
	}
	if (req.type === 'confirm') return false;
	if (req.type === 'prompt') return null;
	return undefined;
}

/**
 * Resolves a synchronous `alert`/`confirm`/`prompt` request and writes the
 * encoded result into `dialogBuffer`, waking the blocked worker via
 * `Atomics.notify()`.
 */
export function handleSyncDialogBuffer(
	dialogBuffer: SharedArrayBuffer,
	req: WorkerDialogRequest,
	onDialog?: WorkerDialogHandler,
): void {
	const ctrl = new Int32Array(dialogBuffer, 0, 16);
	const payload = new Uint8Array(dialogBuffer, SYNC_DIALOG_HEADER_BYTES);
	const typeCode =
		req.type === 'confirm'
			? SYNC_DIALOG_TYPE.CONFIRM
			: req.type === 'prompt'
				? SYNC_DIALOG_TYPE.PROMPT
				: SYNC_DIALOG_TYPE.ALERT;
	Atomics.store(ctrl, SYNC_DIALOG_IDX_TYPE, typeCode);

	let resultState: number = SYNC_DIALOG_STATE.CANCEL;
	let resultLen = 0;
	try {
		const rawResult = invokeDialogHandler(req, onDialog);
		if (req.type === 'alert') {
			resultState = SYNC_DIALOG_STATE.OK;
		} else if (req.type === 'confirm') {
			resultState = rawResult ? SYNC_DIALOG_STATE.OK : SYNC_DIALOG_STATE.CANCEL;
		} else if (rawResult !== null && rawResult !== undefined) {
			const text =
				typeof rawResult === 'string' ? rawResult : String(rawResult);
			resultLen = writeAsciiOrEncodeInto(text, payload, false);
			resultState = SYNC_DIALOG_STATE.OK;
		}
	} catch {
		resultState = SYNC_DIALOG_STATE.CANCEL;
		resultLen = 0;
	}
	Atomics.store(ctrl, SYNC_DIALOG_IDX_RESULT_LEN, resultLen);
	Atomics.store(ctrl, SYNC_DIALOG_IDX_STATE, resultState);
	Atomics.notify(ctrl, SYNC_DIALOG_IDX_STATE, 1);
}

function parseSyncDialogRequest(
	payload: Record<string, unknown>,
): WorkerDialogRequest {
	const type =
		payload.type === 'confirm' || payload.type === 'prompt'
			? payload.type
			: 'alert';
	const message =
		typeof payload.message === 'string'
			? payload.message
			: String(payload.message ?? '');
	const defaultValue =
		typeof payload.defaultValue === 'string' ? payload.defaultValue : undefined;
	return { type, message, defaultValue };
}

interface PendingEval {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

interface ShadowWebSocketEntry {
	send: (
		data: string | ArrayBuffer | ArrayBufferView | Uint8Array | Blob,
	) => void;
	close: (code?: number, reason?: string) => void;
}

export class ShadowFrame {
	readonly tabId: string;
	readonly container: HostElementLike;
	readonly viewport: ViewportHost;

	get element(): HostElementLike {
		return this.container;
	}

	get renderMode(): RenderMode {
		return 'shadow';
	}

	private urlValue: string;
	private originValue: string;
	private siteKeyValue: string;
	private workerSiteKey: string;
	private readonly isolationValue: WorkerIsolationMode;
	private readonly dedicatedValue: boolean;
	private titleValue = '';
	private loadingValue = false;
	private iconValue: string | null = null;
	private descriptionValue: string | null = null;
	private themeColorValue: string | null = null;
	private pageColorSchemeValue: string | null = null;
	private currentCookies: string;
	private historyEntries: string[] = [];
	private historyIndex = -1;
	private pool: WorkerPool;
	private ownsPool: boolean;
	private handle: WorkerTabHandle;
	private worker: PoolWorkerLike | null;
	private workerMessageListener: ((ev: PoolWorkerMessageEvent) => void) | null =
		null;
	private useRealWorker: boolean;
	private readonly workerScope?: string;
	private readonly resolvedWorkerUrl?: string;
	private readonly remoteWorkerUrl?: string;
	private remoteSidecar: RemoteWorkerClient | null = null;
	private remoteChildPool: WorkerPool | null = null;
	private remoteWorkerDirty = false;
	private migratedToBrowser = false;
	private migrationBounceCount = 0;
	private readonly onExecutionMigrated?: (info: {
		reason: string;
		url: string;
		elapsedMs: number;
		direction?: 'to-browser' | 'to-remote';
	}) => void;
	private workerReady = false;
	private hasLoadedHtml = false;
	private blobCacheGen = 0;
	private dialogBuffer: SharedArrayBuffer | null;
	private syncLayoutBuffer: SharedArrayBuffer | null;
	private inProcessRuntime: VdomWorkerRuntime | null;
	private readonly fetchHtml?: (
		url: string,
		init?: ShadowNavigateInit,
	) => Promise<string | { html: string; url?: string; cookies?: string }>;
	private readonly fetchResource?: VdomResourceLoader;
	private readonly fetchBinaryResource?: WorkerBinaryFetchFn;
	private readonly connectWebSocket?: ShadowWebSocketConnector;
	private readonly openTcpStream?: OpenTcpStreamFn;
	/** Marker of the last ready-state bundle this frame accepted, for metrics and tests. */
	private acceptedReadyMeta: ReadyStatePayload | null = null;
	/** Why the last ready-state bundle was dropped for the plain HTML entry. */
	private rejectedReadyReason: string | null = null;
	private readonly pendingWsHandoffs = new Map<
		string,
		{ payload: WsHandoffPayload; expiresAt: number }
	>();
	private readonly onNavigate?: (
		url: string,
		info?: {
			method?: string;
			body?: string | null;
			contentType?: string;
			target?: string;
			tabId?: string;
		},
	) => void;
	private readonly frameBridge?: string;
	private readonly onFrameMessage?: (
		data: unknown,
		targetOrigin?: string,
	) => void;
	private readonly onOpen?: (req: WorkerOpenRequest) => void;
	private readonly onTitleChange?: (title: string) => void;
	private readonly onIconChange?: (iconUrl: string | null) => void;
	private readonly onThemeColorChange?: (themeColor: string | null) => void;
	private readonly onUrlChange?: (
		url: string,
		meta?: { replace?: boolean },
	) => void;
	private readonly getAdblockPage?: (url: string) => Promise<{
		hide?: string[];
		procedural?: string[];
		script?: string;
		exceptions?: string[];
		generichide?: boolean;
	} | null>;
	private readonly getAdblockClassIds?: (
		classes: string[],
		ids: string[],
		exceptions: string[],
	) => Promise<string[]>;
	private cosmeticBaseRules: string[] = [];
	private cosmeticExceptions: string[] = [];
	private cosmeticGenerichide = false;
	private readonly cosmeticClassIdSelectors = new Set<string>();
	private cosmeticNavSeq = 0;
	private lastAdblockEnabled = false;
	private lastAdblockScript: string | undefined;
	private readonly onLoadStateChange?: (loading: boolean) => void;
	private readonly onCookieChange?: (
		cookie: string,
		rawCookie?: string,
	) => void;
	private readonly onAdSlot?: (slot: unknown) => void;
	private readonly onWillNavigate?: (
		url: string,
		userInitiated: boolean,
	) => void;
	private readonly onDisposeCb?: () => void;
	private readonly resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	private readonly hostDocument?: HostDocumentLike;
	private readonly onError?: (error: Error) => void;
	private readonly onDialog?: WorkerDialogHandler;
	private readonly onChildFrame?: (child: ShadowFrameChildRecord) => void;
	private readonly onWebStoreApi?: (
		area: 'webstorePrivate' | 'management',
		call: string,
		args: unknown[],
	) => Promise<{ value?: unknown; error?: string; result?: unknown }>;
	private readonly namespaceCustomProps: boolean;
	private readonly scopeViewportUnits: boolean;
	private readonly hostEnv: ShadowHostEnv;
	private readonly openedPopups = new Map<string, ShadowFrame>();
	private openerLink: {
		opener: ShadowFrame;
		popupId: string;
		hooks?: ShadowOpenerHooks;
	} | null = null;
	private visibilityCleanup: (() => void) | null = null;
	private mediaEnvCleanup: (() => void) | null = null;

	private readonly children = new Map<number, ShadowFrameChildRecord>();
	private readonly childSenders = new Map<
		number,
		(opcode: WireOpcode, payload: unknown) => void
	>();
	private readonly pendingChildWidgetMessages = new Map<
		number,
		Record<string, unknown>[]
	>();
	private readonly loadedChildNodeIds = new Set<number>();
	private readonly pendingChildren = new Map<
		number,
		{ src: string; srcdoc: string; name: string }
	>();
	private readonly deferredBlankChildren = new Map<
		number,
		{ src: string; srcdoc: string; name: string }
	>();
	private readonly pendingEvals = new Map<number, PendingEval>();
	private readonly webSockets = new Map<number, ShadowWebSocketEntry>();
	private readonly assetBlobCache = new Map<string, Promise<string | null>>();
	private readonly inflightBinaryGets = new Map<
		string,
		Promise<Awaited<ReturnType<WorkerBinaryFetchFn>>>
	>();
	private readonly activeStreamFetchAborts = new Map<number, AbortController>();
	private readonly preloadedEdgeResources = new Map<
		string,
		PreloadedEdgeResource
	>();
	private readonly preloadedEdgeRefs = new Map<PreloadedEdgeResource, number>();
	private preloadedEdgeBytes = 0;
	private readonly edgeBundleClient: EdgeBundleClient | null;
	private readonly getRequestCookies?: (
		url: string,
	) => Promise<string> | string;
	private readonly getDocumentCookies?: (
		url: string,
	) => Promise<string> | string;
	private readonly onSetCookies?: (
		entryUrl: string,
		setCookies: string[],
		info: { isTopLevel: boolean; topUrl: string },
	) => Promise<void> | void;
	private readonly getInitialLocalStorage?: (
		origin: string,
	) => Record<string, string> | undefined;
	private readonly onLocalStorageChange?: (
		origin: string,
		key: string | null,
		value: string | null,
	) => void;
	private readonly localStorageCache = new Map<string, Map<string, string>>();
	private activeEdgeBundleNavGen = -1;
	private readonly activeBundleManifest = new Set<string>();
	private activeBundleManifestReceived = false;
	private readonly activeManifestWaiters = new Map<
		string,
		Set<(cancel?: boolean) => void>
	>();
	private activeEdgeBundleWaiters = new Map<
		string,
		Array<(entry: PreloadedEdgeResource | null) => void>
	>();
	private readonly inflightResourceFetches = new Map<string, Promise<string>>();
	private readonly activeBlobUrls = new Map<string, string>();
	private readonly activeBlobAliases = new Map<string, Set<string>>();
	private readonly pinnedBlobUrls = new Set<string>();
	private activeAssetFetches = 0;
	private highPriorityAssetQueue: Array<
		| {
				gen: number;
				run: () => void;
				cancel: () => void;
		  }
		| undefined
	> = [];
	private highPriorityAssetQueueHead = 0;
	private normalAssetQueue: Array<
		| {
				gen: number;
				run: () => void;
				cancel: () => void;
		  }
		| undefined
	> = [];
	private normalAssetQueueHead = 0;
	private readonly inflightAssetAbortControllers = new Set<AbortController>();
	private navGeneration = 0;
	private navAbortController: AbortController | null = null;
	private workerErrorListener: ((ev: unknown) => void) | null = null;
	private unregisterSlotDeath: (() => void) | null = null;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private lastWorkerActivityAt = 0;
	private lastHeartbeatPingAt = 0;
	private crashRecoveryCount = 0;
	private lastCrashRecoveryAt = 0;
	private crashRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
	private webStoreActionCount = 0;
	private readonly cwsFallbackTimers = new Set<ReturnType<typeof setTimeout>>();
	private lastViewportWidth = 0;
	private lastViewportHeight = 0;
	private lastViewportDpr = 1;
	private readonly paintFrames: boolean;
	private readonly paintFrameCodec: 'h264' | 'png' | 'zlib' | 'raw';
	private readonly paintFrameFps?: number;
	private readonly paintFrameBitrate?: number;
	private seqCounter = 1;
	private disposed = false;
	private readonly stats: ShadowFrameWireStats = {
		framesSent: 0,
		framesReceived: 0,
		wireBytesSent: 0,
		wireBytesReceived: 0,
	};

	constructor(
		container: HostElementLike,
		options: ShadowFrameOptions | null = {},
	) {
		const opts = options ?? {};
		this.tabId = opts.tabId ?? nextShadowTabId();
		this.container = container;
		this.urlValue = opts.url ?? 'about:blank';
		this.originValue = originOf(this.urlValue);
		this.siteKeyValue = extractSchemefulSite(this.urlValue);
		this.workerSiteKey = this.siteKeyValue;
		this.isolationValue = opts.isolation === 'ad' ? 'ad' : 'site';
		this.dedicatedValue =
			this.isolationValue === 'ad' || opts.dedicated === true;
		this.currentCookies = opts.initialCookies ?? '';
		if (opts.url && opts.url !== 'about:blank') {
			this.historyEntries.push(opts.url);
			this.historyIndex = 0;
		}
		this.fetchHtml = opts.fetchHtml;
		this.fetchResource = opts.fetchResource;
		this.fetchBinaryResource = opts.fetchBinaryResource;
		this.connectWebSocket = opts.connectWebSocket;
		this.openTcpStream = opts.openTcpStream;
		this.onNavigate = opts.onNavigate;
		this.frameBridge = opts.frameBridge;
		this.onFrameMessage = opts.onFrameMessage;
		this.onOpen = opts.onOpen;
		this.onTitleChange = opts.onTitleChange;
		this.onIconChange = opts.onIconChange;
		this.onThemeColorChange = opts.onThemeColorChange;
		this.onUrlChange = opts.onUrlChange;
		this.getAdblockPage = opts.getAdblockPage;
		this.getAdblockClassIds = opts.getAdblockClassIds;
		this.onLoadStateChange = opts.onLoadStateChange;
		this.onCookieChange = opts.onCookieChange;
		this.onAdSlot = opts.onAdSlot;
		this.onWillNavigate = opts.onWillNavigate;
		this.onDisposeCb = opts.onDispose;
		this.remoteWorkerUrl =
			typeof opts.remoteWorkerUrl === 'string'
				? opts.remoteWorkerUrl.trim() || undefined
				: undefined;
		this.onExecutionMigrated = opts.onExecutionMigrated;
		this.resolveUrl = opts.resolveUrl;
		this.hostDocument = opts.hostDocument;
		this.onError = opts.onError;
		this.onDialog = opts.onDialog;
		this.onChildFrame = opts.onChildFrame;
		this.onWebStoreApi = opts.onWebStoreApi;
		this.getRequestCookies = opts.getRequestCookies;
		this.getDocumentCookies = opts.getDocumentCookies;
		this.onSetCookies = opts.onSetCookies;
		this.getInitialLocalStorage = opts.getInitialLocalStorage;
		this.onLocalStorageChange = opts.onLocalStorageChange;
		this.namespaceCustomProps = opts.namespaceCustomProps ?? true;
		this.scopeViewportUnits = opts.scopeViewportUnits ?? true;
		this.paintFrames = opts.paintFrames === true;
		this.paintFrameCodec = opts.paintFrameCodec ?? 'h264';
		this.paintFrameFps = opts.paintFrameFps;
		this.paintFrameBitrate = opts.paintFrameBitrate;
		const containerColorScheme = opts.hostEnv?.colorScheme
			? null
			: readContainerExplicitColorScheme(container);
		this.hostEnv = collectHostEnv(
			containerColorScheme
				? { ...opts.hostEnv, colorScheme: containerColorScheme }
				: opts.hostEnv,
		);
		if (opts.edgeBundle instanceof EdgeBundleClient) {
			this.edgeBundleClient = opts.edgeBundle;
		} else if (
			opts.edgeBundle &&
			typeof opts.edgeBundle === 'object' &&
			opts.edgeBundle.enabled !== false
		) {
			this.edgeBundleClient = new EdgeBundleClient({
				endpoint: opts.edgeBundle.endpoint,
				fetchImpl: opts.edgeBundle.fetchImpl,
				wispTransport: opts.edgeBundle.wispTransport,
				cacheManifest:
					opts.edgeBundle.cacheManifest ?? new ClientCacheManifest(2048),
				defaultFlags: opts.edgeBundle.defaultFlags ?? PB_FLAG.JS | PB_FLAG.CSS,
				brotli: opts.edgeBundle.brotli,
				gzip: opts.edgeBundle.gzip,
				readyState: opts.edgeBundle.readyState,
				onSubresourceCached: opts.edgeBundle.onSubresourceCached,
				readyPromise: opts.edgeBundle.readyPromise,
				backoffMs: opts.edgeBundle.backoffMs,
			});
		} else {
			this.edgeBundleClient = null;
		}

		this.viewport = new ViewportHost(container, {
			instanceId: this.tabId,
			baseUrl: this.urlValue,
			hostDocument: opts.hostDocument,
			resolveUrl: opts.resolveUrl,
			loadAssetBlobUrl:
				opts.fetchBinaryResource || this.edgeBundleClient
					? (absUrl, highPriority) =>
							this.loadAssetBlobUrl(absUrl, highPriority)
					: undefined,
			ownsAssetBlobUrls: false,
			namespaceCustomProps: this.namespaceCustomProps,
			scopeViewportUnits: this.scopeViewportUnits,
			colorScheme: this.hostEnv.colorScheme,
			reducedMotion: this.hostEnv.reducedMotion,
			forcedColors: this.hostEnv.forcedColors,
			prefersContrast: this.hostEnv.prefersContrast,
			prefersReducedTransparency: this.hostEnv.prefersReducedTransparency,
			invertedColors: this.hostEnv.invertedColors,
			colorGamut: this.hostEnv.colorGamut,
			hover: this.hostEnv.hover,
			anyHover: this.hostEnv.anyHover,
			pointer: this.hostEnv.pointer,
			anyPointer: this.hostEnv.anyPointer,
			transparentCanvas: this.isolationValue === 'ad',
			onEvent: (ev) => this.forwardEventToWorker(ev),
			onLayoutSync: (entries) => {
				if (this.disposed || entries.length === 0) return;
				this.sendToWorker(WIRE_OP.LAYOUT_SYNC, { entries });
			},
			onViewportResize: (width, height, dpr) => {
				this.sendViewportResize(width, height, dpr);
			},
			onCosmeticClassIds: this.getAdblockClassIds
				? (classes, ids) => {
						if (
							this.disposed ||
							this.cosmeticGenerichide ||
							!this.getAdblockClassIds
						) {
							return;
						}
						const seq = this.cosmeticNavSeq;
						const exc = this.cosmeticExceptions;
						void this.getAdblockClassIds(classes, ids, exc)
							.then((selectors) => {
								if (
									this.disposed ||
									seq !== this.cosmeticNavSeq ||
									!selectors?.length
								) {
									return;
								}
								let added = false;
								for (const sel of selectors) {
									if (sel && !this.cosmeticClassIdSelectors.has(sel)) {
										this.cosmeticClassIdSelectors.add(sel);
										added = true;
									}
								}
								if (added) this.rebuildCosmeticCss();
							})
							.catch(() => {});
					}
				: undefined,
			onMediaEvent: (ev) => {
				if (this.disposed) return;
				this.sendToWorker(WIRE_OP.MEDIA_EVENT, ev);
			},
			onImageLoadState: (state) => {
				if (this.disposed) return;
				this.sendToWorker(WIRE_OP.CUSTOM, {
					kind: 'IMAGE_LOAD_STATE',
					type: 'IMAGE_LOAD_STATE',
					tabId: this.tabId,
					...state,
				});
			},
			onCanvasTransfer: this.remoteWorkerUrl
				? undefined
				: (nodeId, offscreen) => {
						if (this.disposed) return;
						if (this.inProcessRuntime) {
							this.inProcessRuntime.handleMessage({
								opcode: WIRE_OP.CANVAS_TRANSFER,
								tabId: this.tabId,
								nodeId,
								offscreen,
							});
							return;
						}
						const msg = {
							opcode: WIRE_OP.CANVAS_TRANSFER,
							tabId: this.tabId,
							nodeId,
							offscreen,
						};
						if (this.pool.getSlotTabCount(this.tabId) > 1) {
							this.handle.postMessage({ __stompTabId: this.tabId, data: msg }, [
								offscreen,
							]);
						} else {
							this.handle.postMessage(msg, [offscreen]);
						}
					},
			onHostInteract: opts.onHostInteract,
		});

		const resolvedWorkerUrl =
			!opts.inProcess && typeof Worker === 'function'
				? (opts.workerUrl ?? defaultWorkerUrl())
				: undefined;
		this.resolvedWorkerUrl = resolvedWorkerUrl;
		this.workerScope = deriveWorkerScope(resolvedWorkerUrl);
		const hasRemoteWorker = Boolean(this.remoteWorkerUrl);
		const useRealWorker =
			hasRemoteWorker ||
			(!opts.inProcess &&
				typeof resolvedWorkerUrl === 'string' &&
				resolvedWorkerUrl.length > 0 &&
				typeof Worker === 'function');
		this.useRealWorker = useRealWorker;

		if (hasRemoteWorker) {
			this.pool = new WorkerPool({
				workerFactory: () =>
					new RemoteWorkerClient(
						this.remoteWorkerUrl!,
					) as unknown as PoolWorkerLike,
			});
			this.remoteChildPool = new WorkerPool({
				workerFactory: () =>
					new RemoteWorkerClient(
						this.remoteWorkerUrl!,
					) as unknown as PoolWorkerLike,
			});
			this.ownsPool = true;
		} else if (opts.pool) {
			this.pool = opts.pool;
			this.ownsPool = false;
		} else {
			this.pool = new WorkerPool({
				workerFactory: useRealWorker
					? () => new Worker(resolvedWorkerUrl!) as unknown as PoolWorkerLike
					: undefined,
			});
			this.ownsPool = true;
		}

		this.handle = this.pool.acquire(this.tabId, this.siteKeyValue, {
			isolation: this.isolationValue,
			dedicated: hasRemoteWorker ? true : this.dedicatedValue,
			origin: this.originValue,
		});
		this.worker = this.pool.getWorker(this.tabId);

		if (hasRemoteWorker && this.worker) {
			this.inProcessRuntime = null;
			this.dialogBuffer = null;
			this.syncLayoutBuffer = null;
			this.attachRealWorker(this.worker);
		} else if (useRealWorker && this.worker) {
			this.inProcessRuntime = null;
			this.dialogBuffer = allocateDialogBuffer();
			this.syncLayoutBuffer = allocateLayoutBuffer();
			if (this.syncLayoutBuffer) {
				this.viewport.setSyncLayoutActive(true);
			}
			this.attachRealWorker(this.worker);
		} else {
			// In-process VdomWorkerRuntime still communicates strictly over binary
			// WireProtocol frames (zero JSON).
			this.dialogBuffer = null;
			this.syncLayoutBuffer = null;
			this.inProcessRuntime = this.createInProcessRuntime();
			this.sendToWorker(WIRE_OP.INIT, this.buildInitPayload(this.originValue));
		}
		const initialVp = this.viewport.viewportSize;
		if (initialVp.width > 0 && initialVp.height > 0) {
			this.sendViewportResize(initialVp.width, initialVp.height, initialVp.dpr);
		}
		this.bindHostVisibility();
		this.bindHostMediaListeners();
		if (!opts.hostEnv?.userAgentData) {
			this.probeHighEntropyUserAgentData();
		}
	}

	private buildInitPayload(
		origin: string,
		tabId = this.tabId,
		url = this.urlValue,
		includeOpener = true,
	): Record<string, unknown> {
		const initialLocalStorage = this.readOriginLocalStorageSeed(origin);
		const hostMseCodecs = this.hostEnv.hostMseCodecs ?? probeHostMseCodecs();
		const out: Record<string, unknown> = {
			tabId,
			url,
			origin,
			initialCookies: this.currentCookies,
		};
		if (initialLocalStorage) out.initialLocalStorage = initialLocalStorage;
		if (includeOpener && this.openerLink) out.hasOpener = true;
		if (this.frameBridge) out.frameBridge = this.frameBridge;
		Object.assign(out, this.hostEnv);
		if (hostMseCodecs) out.hostMseCodecs = hostMseCodecs;
		if (this.paintFrames) {
			out.paintFrames = true;
			out.paintFrameCodec = this.paintFrameCodec;
			if (this.paintFrameFps) out.paintFrameFps = this.paintFrameFps;
			if (this.paintFrameBitrate)
				out.paintFrameBitrate = this.paintFrameBitrate;
		}
		return out;
	}

	private readOriginLocalStorageSeed(
		origin: string,
	): Record<string, string> | undefined {
		if (!origin || origin === 'null') return undefined;
		let bucket = this.localStorageCache.get(origin);
		if (!bucket && this.getInitialLocalStorage) {
			const seeded = this.getInitialLocalStorage(origin);
			if (seeded && typeof seeded === 'object') {
				bucket = new Map<string, string>();
				const hasOwn = Object.prototype.hasOwnProperty;
				for (const k in seeded) {
					if (hasOwn.call(seeded, k)) {
						const v = seeded[k];
						if (typeof v === 'string') bucket.set(k, v);
					}
				}
				this.localStorageCache.set(origin, bucket);
			}
		}
		if (!bucket || bucket.size === 0) return undefined;
		const out: Record<string, string> = Object.create(null);
		for (const [k, v] of bucket.entries()) {
			out[k] = v;
		}
		return out;
	}

	private recordLocalStorageEntry(
		origin: string,
		key: string | null,
		value: string | null,
	): void {
		if (!origin || origin === 'null') return;
		let bucket = this.localStorageCache.get(origin);
		if (!bucket) {
			if (this.getInitialLocalStorage) {
				const seeded = this.getInitialLocalStorage(origin);
				if (seeded && typeof seeded === 'object') {
					bucket = new Map<string, string>();
					const hasOwn = Object.prototype.hasOwnProperty;
					for (const k in seeded) {
						if (hasOwn.call(seeded, k)) {
							const v = seeded[k];
							if (typeof v === 'string') bucket.set(k, v);
						}
					}
				}
			}
			if (!bucket) bucket = new Map<string, string>();
			this.localStorageCache.set(origin, bucket);
		}
		if (key === null) {
			bucket.clear();
		} else if (value === null) {
			bucket.delete(key);
		} else {
			bucket.set(key, value);
		}
	}

	private bindHostVisibility(): void {
		const docLike = (this.hostDocument ??
			(typeof document !== 'undefined' ? document : undefined)) as
			| {
					hidden?: boolean;
					addEventListener?: (type: string, fn: () => void) => void;
					removeEventListener?: (type: string, fn: () => void) => void;
			  }
			| undefined;
		if (!docLike || typeof docLike.addEventListener !== 'function') return;
		const onVis = () => {
			if (this.disposed) return;
			this.sendToWorker(WIRE_OP.EVENT, {
				type: 'visibilitychange',
				nodeId: -1,
				hidden: Boolean(docLike.hidden),
			});
		};
		docLike.addEventListener('visibilitychange', onVis);
		this.visibilityCleanup = () => {
			docLike.removeEventListener?.('visibilitychange', onVis);
		};
	}

	private probeHighEntropyUserAgentData(): void {
		const nav =
			typeof navigator !== 'undefined'
				? (navigator as unknown as {
						userAgent?: string;
						userAgentData?: HostNavigatorUADataLike;
					})
				: undefined;
		if (
			typeof nav?.userAgent !== 'string' ||
			!nav.userAgent ||
			nav.userAgent.startsWith('Node.js')
		) {
			return;
		}
		const uad = nav.userAgentData;
		if (!uad || typeof uad.getHighEntropyValues !== 'function') return;
		try {
			void uad
				.getHighEntropyValues([...HIGH_ENTROPY_UA_HINTS])
				.then((high) => {
					if (this.disposed || !high || typeof high !== 'object') return;
					const merged = cloneUserAgentData({
						...(this.hostEnv.userAgentData ?? {}),
						...high,
					} as ShadowHostUserAgentData);
					if (merged) {
						this.hostEnv.userAgentData = merged;
					}
				})
				.catch(() => {});
		} catch {
			// Ignore high-entropy Client Hints probe errors.
		}
	}

	private bindHostMediaListeners(): void {
		if (typeof globalThis.matchMedia !== 'function') return;
		const queries = [
			'(prefers-color-scheme: dark)',
			'(prefers-reduced-motion: reduce)',
			'(forced-colors: active)',
			'(prefers-contrast: more)',
			'(prefers-contrast: less)',
			'(prefers-contrast: custom)',
			'(prefers-reduced-transparency: reduce)',
			'(inverted-colors: inverted)',
			'(color-gamut: rec2020)',
			'(color-gamut: p3)',
			'(color-gamut: srgb)',
			'(hover: hover)',
			'(any-hover: hover)',
			'(pointer: fine)',
			'(pointer: coarse)',
			'(any-pointer: fine)',
			'(any-pointer: coarse)',
		];
		const cleanups: Array<() => void> = [];
		const onMediaChange = () => {
			if (this.disposed) return;
			const next = collectHostMediaPrefs();
			const explicitScheme = readContainerExplicitColorScheme(this.container);
			if (explicitScheme) {
				next.colorScheme = explicitScheme;
			}
			this.setMediaPreferences(next);
		};
		for (const q of queries) {
			try {
				const mql = globalThis.matchMedia(q);
				if (!mql) continue;
				if (typeof mql.addEventListener === 'function') {
					mql.addEventListener('change', onMediaChange);
					cleanups.push(() => {
						try {
							mql.removeEventListener('change', onMediaChange);
						} catch {
							// Ignore listener cleanup errors.
						}
					});
				} else if (typeof mql.addListener === 'function') {
					mql.addListener(onMediaChange);
					cleanups.push(() => {
						try {
							mql.removeListener(onMediaChange);
						} catch {
							// Ignore listener cleanup errors.
						}
					});
				}
			} catch {
				// Ignore invalid media query errors in restricted environments.
			}
		}
		if (cleanups.length > 0) {
			this.mediaEnvCleanup = () => {
				for (const fn of cleanups) fn();
			};
		}
	}

	/**
	 * Updates live host media preferences on `ShadowFrame`, `ViewportHost`, and `vdomWorker`
	 * via `MEDIA_ENV_UPDATE` without reloading the page.
	 */
	setMediaPreferences(
		prefs: Partial<ShadowHostEnv> & {
			width?: number;
			height?: number;
			dpr?: number;
		},
	): void {
		if (this.disposed || !prefs) return;
		let changed = false;
		const viewportPrefs: HostMediaPreferences = {};

		if (
			(prefs.colorScheme === 'light' || prefs.colorScheme === 'dark') &&
			prefs.colorScheme !== this.hostEnv.colorScheme
		) {
			this.hostEnv.colorScheme = prefs.colorScheme;
			viewportPrefs.colorScheme = prefs.colorScheme;
			changed = true;
		}
		if (
			(prefs.reducedMotion === 'no-preference' ||
				prefs.reducedMotion === 'reduce') &&
			prefs.reducedMotion !== this.hostEnv.reducedMotion
		) {
			this.hostEnv.reducedMotion = prefs.reducedMotion;
			viewportPrefs.reducedMotion = prefs.reducedMotion;
			changed = true;
		}
		if (
			(prefs.forcedColors === 'none' || prefs.forcedColors === 'active') &&
			prefs.forcedColors !== this.hostEnv.forcedColors
		) {
			this.hostEnv.forcedColors = prefs.forcedColors;
			viewportPrefs.forcedColors = prefs.forcedColors;
			changed = true;
		}
		if (
			prefs.prefersContrast !== undefined &&
			prefs.prefersContrast !== this.hostEnv.prefersContrast
		) {
			this.hostEnv.prefersContrast = prefs.prefersContrast;
			viewportPrefs.prefersContrast = prefs.prefersContrast;
			changed = true;
		}
		const rt = prefs.prefersReducedTransparency ?? prefs.reducedTransparency;
		if (rt !== undefined && rt !== this.hostEnv.prefersReducedTransparency) {
			this.hostEnv.prefersReducedTransparency = rt;
			viewportPrefs.prefersReducedTransparency = rt;
			changed = true;
		}
		if (
			prefs.invertedColors !== undefined &&
			prefs.invertedColors !== this.hostEnv.invertedColors
		) {
			this.hostEnv.invertedColors = prefs.invertedColors;
			viewportPrefs.invertedColors = prefs.invertedColors;
			changed = true;
		}
		if (
			prefs.colorGamut !== undefined &&
			prefs.colorGamut !== this.hostEnv.colorGamut
		) {
			this.hostEnv.colorGamut = prefs.colorGamut;
			viewportPrefs.colorGamut = prefs.colorGamut;
			changed = true;
		}
		if (prefs.hover !== undefined && prefs.hover !== this.hostEnv.hover) {
			this.hostEnv.hover = prefs.hover;
			viewportPrefs.hover = prefs.hover;
			changed = true;
		}
		if (
			prefs.anyHover !== undefined &&
			prefs.anyHover !== this.hostEnv.anyHover
		) {
			this.hostEnv.anyHover = prefs.anyHover;
			viewportPrefs.anyHover = prefs.anyHover;
			changed = true;
		}
		if (prefs.pointer !== undefined && prefs.pointer !== this.hostEnv.pointer) {
			this.hostEnv.pointer = prefs.pointer;
			viewportPrefs.pointer = prefs.pointer;
			changed = true;
		}
		if (
			prefs.anyPointer !== undefined &&
			prefs.anyPointer !== this.hostEnv.anyPointer
		) {
			this.hostEnv.anyPointer = prefs.anyPointer;
			viewportPrefs.anyPointer = prefs.anyPointer;
			changed = true;
		}
		const rawDpr = prefs.dpr ?? prefs.devicePixelRatio;
		if (
			typeof rawDpr === 'number' &&
			Number.isFinite(rawDpr) &&
			rawDpr > 0 &&
			rawDpr !== this.hostEnv.devicePixelRatio
		) {
			this.hostEnv.devicePixelRatio = rawDpr;
			viewportPrefs.dpr = rawDpr;
			changed = true;
		}
		const hasSize =
			typeof prefs.width === 'number' &&
			prefs.width > 0 &&
			typeof prefs.height === 'number' &&
			prefs.height > 0;
		if (!changed && !hasSize) return;

		if (hasOwnKey(viewportPrefs)) {
			this.viewport.setMediaPreferences(viewportPrefs);
		}
		const workerMsg: Record<string, unknown> = {
			kind: 'MEDIA_ENV_UPDATE',
			type: 'MEDIA_ENV_UPDATE',
		};
		if (this.hostEnv.colorScheme)
			workerMsg.colorScheme = this.hostEnv.colorScheme;
		if (this.hostEnv.reducedMotion)
			workerMsg.reducedMotion = this.hostEnv.reducedMotion;
		if (this.hostEnv.forcedColors)
			workerMsg.forcedColors = this.hostEnv.forcedColors;
		if (this.hostEnv.prefersContrast)
			workerMsg.prefersContrast = this.hostEnv.prefersContrast;
		if (this.hostEnv.prefersReducedTransparency)
			workerMsg.prefersReducedTransparency =
				this.hostEnv.prefersReducedTransparency;
		if (this.hostEnv.invertedColors)
			workerMsg.invertedColors = this.hostEnv.invertedColors;
		if (this.hostEnv.colorGamut) workerMsg.colorGamut = this.hostEnv.colorGamut;
		if (this.hostEnv.hover) workerMsg.hover = this.hostEnv.hover;
		if (this.hostEnv.anyHover) workerMsg.anyHover = this.hostEnv.anyHover;
		if (this.hostEnv.pointer) workerMsg.pointer = this.hostEnv.pointer;
		if (this.hostEnv.anyPointer) workerMsg.anyPointer = this.hostEnv.anyPointer;
		if (hasSize) {
			workerMsg.width = Math.round(prefs.width!);
			workerMsg.height = Math.round(prefs.height!);
		}
		if (this.hostEnv.devicePixelRatio !== undefined) {
			workerMsg.dpr = this.hostEnv.devicePixelRatio;
			workerMsg.devicePixelRatio = this.hostEnv.devicePixelRatio;
		}
		this.sendToWorker(WIRE_OP.CUSTOM, workerMsg);
		for (const [nodeId, sendChild] of this.childSenders.entries()) {
			const child = this.children.get(nodeId);
			sendChild(
				WIRE_OP.CUSTOM,
				child ? { ...workerMsg, tabId: child.tabId } : workerMsg,
			);
		}
	}

	private createInProcessRuntime(): VdomWorkerRuntime {
		return new VdomWorkerRuntime(
			(msg, transfer) => {
				let ports: MessagePortLike[] | undefined;
				if (Array.isArray(transfer)) {
					for (let i = 0; i < transfer.length; i++) {
						const item = transfer[i];
						if (
							item &&
							typeof (item as VdomPortLike).postMessage === 'function'
						) {
							if (ports === undefined) ports = [item as MessagePortLike];
							else ports.push(item as MessagePortLike);
						}
					}
				}
				this.handleWorkerInbound(msg, ports);
			},
			{
				fetchResource: this.resolveResourceLoader(),
				fetchBinaryResource: this.resolveBinaryResourceLoader(),
				onSyncDialog: this.onDialog,
			},
		);
	}

	private startWorkerHeartbeat(): void {
		this.stopWorkerHeartbeat();
		this.lastWorkerActivityAt = Date.now();
		this.lastHeartbeatPingAt = 0;
		this.heartbeatTimer = setInterval(() => {
			if (this.disposed || !this.worker || !this.workerReady) return;
			if (
				typeof document !== 'undefined' &&
				document.visibilityState === 'hidden'
			) {
				// Reset activity tracking while backgrounded so returning to the tab
				// never triggers a false-positive unresponsive worker kill.
				this.lastWorkerActivityAt = Date.now();
				this.lastHeartbeatPingAt = 0;
				return;
			}
			const now = Date.now();
			if (this.lastHeartbeatPingAt === 0) {
				this.lastHeartbeatPingAt = now;
			} else if (
				now - this.lastHeartbeatPingAt >= WORKER_HEARTBEAT_TIMEOUT_MS &&
				now - this.lastWorkerActivityAt >= WORKER_HEARTBEAT_TIMEOUT_MS
			) {
				this.handleWorkerCrash(
					new Error('ShadowFrame worker unresponsive for 30s'),
				);
				return;
			}
			this.sendToWorker(WIRE_OP.PING, { tabId: this.tabId });
		}, WORKER_HEARTBEAT_INTERVAL_MS);
	}

	private stopWorkerHeartbeat(): void {
		if (this.heartbeatTimer !== null) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		this.lastHeartbeatPingAt = 0;
	}

	private attachRealWorker(worker: PoolWorkerLike): void {
		this.unregisterSlotDeath?.();
		this.unregisterSlotDeath = this.pool.addSlotDeathListener(
			this.tabId,
			(err) => {
				if (!this.disposed && this.worker !== null) {
					this.handleWorkerCrash(err);
				}
			},
		);
		// Dedicated RemoteWorkerClient sockets never carry stale frames from another
		// tab (unlike pooled local Web Workers), so match childWorkerReady and do not
		// drop early WIRE_OP.MUTATIONS frames while waiting for WIRE_OP.READY.
		this.workerReady = worker instanceof RemoteWorkerClient;
		const listener = (ev: PoolWorkerMessageEvent) => {
			const raw = ev.data;
			if (raw && typeof raw === 'object' && '__stompTabId' in raw) {
				const env = raw as { __stompTabId: unknown; data: unknown };
				if (env.__stompTabId !== this.tabId) return;
				this.workerReady = true;
				this.handleWorkerInbound(env.data, ev.ports);
				return;
			}
			let preDecoded: WireFrame<Record<string, unknown>> | undefined;
			if (!this.workerReady) {
				if (isWireFrame(raw)) {
					try {
						const peek = decodeWireFrame<Record<string, unknown>>(raw);
						if (
							peek.opcode === WIRE_OP.READY &&
							peek.payload?.tabId === this.tabId
						) {
							this.workerReady = true;
							preDecoded = peek;
						} else if (
							typeof peek.payload?.tabId === 'string' &&
							peek.payload.tabId !== this.tabId
						) {
							return;
						} else if (peek.opcode !== WIRE_OP.READY) {
							return;
						}
					} catch {
						return;
					}
				} else if (
					raw &&
					typeof raw === 'object' &&
					typeof (raw as Record<string, unknown>).tabId === 'string' &&
					(raw as Record<string, unknown>).tabId !== this.tabId
				) {
					return;
				}
			}
			this.handleWorkerInbound(raw, ev.ports, preDecoded);
		};
		this.workerMessageListener = listener;
		const errorListener = (ev: unknown) => {
			const msg =
				ev && typeof ev === 'object' && 'message' in ev
					? String((ev as { message?: unknown }).message || 'Worker crashed')
					: 'ShadowFrame worker crashed';
			this.handleWorkerCrash(new Error(msg));
		};
		this.workerErrorListener = errorListener;
		if (typeof worker.addEventListener === 'function') {
			worker.addEventListener('message', listener);
			(
				worker as PoolWorkerLike & {
					addEventListener: (type: string, fn: (ev: unknown) => void) => void;
				}
			).addEventListener('error', errorListener);
		} else if (typeof worker.onMessage === 'function') {
			worker.onMessage(listener);
		}
		if (!(worker instanceof RemoteWorkerClient)) {
			sendWasmModulesToWorker(this.handle, this.tabId, this.workerScope);
		}
		this.sendToWorker(WIRE_OP.INIT, this.buildInitPayload(this.originValue));
		if (this.dialogBuffer) {
			this.handle.postMessage({
				type: 'SYNC_DIALOG_INIT',
				tabId: this.tabId,
				dialogBuffer: this.dialogBuffer,
			});
		}
		if (this.syncLayoutBuffer) {
			this.handle.postMessage({
				type: 'SYNC_LAYOUT_INIT',
				tabId: this.tabId,
				syncLayoutBuffer: this.syncLayoutBuffer,
			});
		}
		this.startWorkerHeartbeat();
	}

	private handleMigrateToBrowser(payload: Record<string, unknown>): void {
		if (this.migratedToBrowser || this.disposed) return;
		const startMs =
			typeof performance !== 'undefined' &&
			typeof performance.now === 'function'
				? performance.now()
				: Date.now();
		const snapshot =
			payload.snapshot && typeof payload.snapshot === 'object'
				? (payload.snapshot as Record<string, unknown>)
				: {};
		const nextUrl =
			typeof snapshot.url === 'string' && snapshot.url
				? snapshot.url
				: typeof payload.url === 'string' && payload.url
					? payload.url
					: this.urlValue;
		const nextOrigin = originOf(nextUrl);
		if (
			isHttpUrl(this.urlValue) &&
			isHttpUrl(nextUrl) &&
			nextOrigin !== this.originValue
		) {
			return;
		}
		const nextSiteKey = extractSchemefulSite(nextUrl);
		const snapshotHtml = typeof snapshot.html === 'string' ? snapshot.html : '';
		const snapshotCookies =
			typeof snapshot.cookies === 'string' ? snapshot.cookies : undefined;
		const snapshotLocalStorage =
			snapshot.localStorage &&
			typeof snapshot.localStorage === 'object' &&
			!Array.isArray(snapshot.localStorage)
				? (snapshot.localStorage as Record<string, unknown>)
				: null;

		this.stopWorkerHeartbeat();
		this.unregisterSlotDeath?.();
		this.unregisterSlotDeath = null;

		const oldWorker = this.worker;
		if (oldWorker && this.workerMessageListener) {
			oldWorker.removeEventListener?.('message', this.workerMessageListener);
			this.workerMessageListener = null;
		}
		if (oldWorker && this.workerErrorListener) {
			(
				oldWorker as PoolWorkerLike & {
					removeEventListener?: (
						type: string,
						fn: (ev: unknown) => void,
					) => void;
				}
			).removeEventListener?.('error', this.workerErrorListener);
			this.workerErrorListener = null;
		}

		// Keep the RemoteWorkerClient alive as a sidecar so server-side
		// Workers/ServiceWorkers and cookie/storage sync continue running.
		if (oldWorker instanceof RemoteWorkerClient) {
			this.remoteSidecar = oldWorker;
			const sidecarListener = (ev: PoolWorkerMessageEvent) => {
				if (this.disposed) return;
				const raw = ev.data;
				if (!isWireFrame(raw)) return;
				let decoded: { opcode: WireOpcode; payload: Record<string, unknown> };
				try {
					decoded = decodeWireFrame<Record<string, unknown>>(raw);
				} catch {
					return;
				}
				if (decoded.opcode !== WIRE_OP.CUSTOM || !decoded.payload) return;
				const kind =
					typeof decoded.payload.kind === 'string'
						? decoded.payload.kind
						: typeof decoded.payload.type === 'string'
							? decoded.payload.type
							: '';
				if (kind === 'COOKIE_CHANGE') {
					const cookie =
						typeof decoded.payload.cookie === 'string'
							? decoded.payload.cookie
							: '';
					const rawCookie =
						typeof decoded.payload.rawCookie === 'string'
							? decoded.payload.rawCookie
							: undefined;
					this.currentCookies = cookie;
					this.onCookieChange?.(cookie, rawCookie);
				} else if (kind === 'LOCAL_STORAGE_CHANGE') {
					const lsOrigin =
						typeof decoded.payload.origin === 'string' && decoded.payload.origin
							? decoded.payload.origin
							: this.originValue;
					const lsKey =
						typeof decoded.payload.key === 'string'
							? decoded.payload.key
							: null;
					const lsVal =
						typeof decoded.payload.value === 'string'
							? decoded.payload.value
							: null;
					if (lsOrigin && lsOrigin !== 'null') {
						this.recordLocalStorageEntry(lsOrigin, lsKey, lsVal);
						this.onLocalStorageChange?.(lsOrigin, lsKey, lsVal);
					}
				} else if (kind === 'REMOTE_WORKER_MESSAGE') {
					if (!this.disposed) {
						this.sendToWorker(WIRE_OP.CUSTOM, decoded.payload);
					}
				} else if (kind === 'REMOTE_WORKER_ERROR') {
					const msg =
						typeof decoded.payload.message === 'string'
							? decoded.payload.message
							: 'Remote worker error';
					this.onError?.(new Error(msg));
				}
			};
			this.remoteSidecar.addEventListener('message', sidecarListener);
		}

		this.migratedToBrowser = true;
		this.urlValue = nextUrl;
		this.originValue = nextOrigin;
		this.siteKeyValue = nextSiteKey;
		this.viewport.setBaseUrl(nextUrl);
		this.resetPageStateForNavigation();
		if (snapshotCookies !== undefined) {
			this.currentCookies = snapshotCookies;
		}
		if (snapshotLocalStorage && nextOrigin && nextOrigin !== 'null') {
			const hasOwn = Object.prototype.hasOwnProperty;
			for (const k in snapshotLocalStorage) {
				if (hasOwn.call(snapshotLocalStorage, k)) {
					const v = snapshotLocalStorage[k];
					if (typeof v === 'string') {
						this.recordLocalStorageEntry(nextOrigin, k, v);
					}
				}
			}
		}

		const canSpawnWebWorker =
			typeof Worker === 'function' &&
			typeof this.resolvedWorkerUrl === 'string' &&
			this.resolvedWorkerUrl.length > 0;
		if (canSpawnWebWorker) {
			const localWorkerUrl = this.resolvedWorkerUrl!;
			this.pool = new WorkerPool({
				workerFactory: () =>
					new Worker(localWorkerUrl) as unknown as PoolWorkerLike,
			});
			this.ownsPool = true;
			this.handle = this.pool.acquire(this.tabId, this.siteKeyValue, {
				isolation: this.isolationValue,
				dedicated: true,
				origin: this.originValue,
			});
			this.worker = this.pool.getWorker(this.tabId);
			this.inProcessRuntime = null;
			this.useRealWorker = true;
			this.dialogBuffer = allocateDialogBuffer();
			this.syncLayoutBuffer = allocateLayoutBuffer();
			if (this.syncLayoutBuffer) {
				this.viewport.setSyncLayoutActive(true);
			}
			if (this.worker) {
				this.attachRealWorker(this.worker);
			}
		} else {
			this.worker = null;
			this.useRealWorker = false;
			this.dialogBuffer = null;
			this.syncLayoutBuffer = null;
			this.inProcessRuntime = this.createInProcessRuntime();
			this.sendToWorker(WIRE_OP.INIT, this.buildInitPayload(this.originValue));
		}

		const initialLocalStorage = this.readOriginLocalStorageSeed(
			this.originValue,
		);
		this.hasLoadedHtml = true;
		const loadMsg: Record<string, unknown> = {
			html: snapshotHtml,
			url: nextUrl,
			initialCookies: this.currentCookies,
			offloadedFromRemote: true,
		};
		if (initialLocalStorage) loadMsg.initialLocalStorage = initialLocalStorage;
		if (snapshot.state !== undefined) loadMsg.ssrState = snapshot.state;
		this.sendToWorker(WIRE_OP.LOAD_HTML, loadMsg);

		const endMs =
			typeof performance !== 'undefined' &&
			typeof performance.now === 'function'
				? performance.now()
				: Date.now();
		this.onExecutionMigrated?.({
			reason: String(payload.reason || 'raf-loop'),
			url: nextUrl,
			elapsedMs: Math.round(endMs - startMs),
			direction: 'to-browser',
		});
	}

	private handleMigrateToRemote(payload: Record<string, unknown>): void {
		if (!this.migratedToBrowser || !this.remoteWorkerUrl || this.disposed) {
			return;
		}
		if (this.migrationBounceCount >= 2) {
			return;
		}
		this.migrationBounceCount += 1;
		const startMs =
			typeof performance !== 'undefined' &&
			typeof performance.now === 'function'
				? performance.now()
				: Date.now();
		const snapshot =
			payload.snapshot && typeof payload.snapshot === 'object'
				? (payload.snapshot as Record<string, unknown>)
				: {};
		const nextUrl =
			typeof snapshot.url === 'string' && snapshot.url
				? snapshot.url
				: typeof payload.url === 'string' && payload.url
					? payload.url
					: this.urlValue;
		const nextOrigin = originOf(nextUrl);
		if (
			isHttpUrl(this.urlValue) &&
			isHttpUrl(nextUrl) &&
			nextOrigin !== this.originValue
		) {
			return;
		}
		const nextSiteKey = extractSchemefulSite(nextUrl);
		if (typeof snapshot.cookies === 'string') {
			this.currentCookies = snapshot.cookies;
		}
		if (
			snapshot.localStorage &&
			typeof snapshot.localStorage === 'object' &&
			!Array.isArray(snapshot.localStorage) &&
			nextOrigin &&
			nextOrigin !== 'null'
		) {
			const localStorage = snapshot.localStorage as Record<string, unknown>;
			const hasOwn = Object.prototype.hasOwnProperty;
			for (const k in localStorage) {
				if (hasOwn.call(localStorage, k)) {
					const v = localStorage[k];
					if (typeof v === 'string') {
						this.recordLocalStorageEntry(nextOrigin, k, v);
					}
				}
			}
		}

		this.resetMigrationToRemote();
		this.urlValue = nextUrl;
		this.originValue = nextOrigin;
		this.siteKeyValue = nextSiteKey;
		this.viewport.setBaseUrl(nextUrl);
		this.resetPageStateForNavigation();

		this.handle = this.pool.acquire(this.tabId, this.siteKeyValue, {
			isolation: this.isolationValue,
			dedicated: true,
			origin: this.originValue,
		});
		this.worker = this.pool.getWorker(this.tabId);
		if (this.worker) {
			this.attachRealWorker(this.worker);
			this.workerSiteKey = this.siteKeyValue;
			if (this.lastViewportWidth > 0 && this.lastViewportHeight > 0) {
				this.sendToWorker(WIRE_OP.CUSTOM, {
					kind: 'VIEWPORT_RESIZE',
					type: 'VIEWPORT_RESIZE',
					width: this.lastViewportWidth,
					height: this.lastViewportHeight,
					dpr: this.lastViewportDpr,
					initial: true,
				});
			}
		}
		this.setLoading(true);
		const initialLocalStorage = this.readOriginLocalStorageSeed(
			this.originValue,
		);
		this.hasLoadedHtml = true;
		this.remoteWorkerDirty = true;
		const remoteMsg: Record<string, unknown> = {
			kind: 'REMOTE_NAVIGATE',
			type: 'REMOTE_NAVIGATE',
			tabId: this.tabId,
			url: nextUrl,
			initialCookies: this.currentCookies,
		};
		if (initialLocalStorage)
			remoteMsg.initialLocalStorage = initialLocalStorage;
		remoteMsg.adblockEnabled = this.lastAdblockEnabled;
		if (this.lastAdblockScript)
			remoteMsg.adblockScript = this.lastAdblockScript;
		this.sendToWorker(WIRE_OP.CUSTOM, remoteMsg);

		const endMs =
			typeof performance !== 'undefined' &&
			typeof performance.now === 'function'
				? performance.now()
				: Date.now();
		this.onExecutionMigrated?.({
			reason: String(payload.reason || 'raf-idle'),
			url: nextUrl,
			elapsedMs: Math.round(endMs - startMs),
			direction: 'to-remote',
		});
	}

	private resetMigrationToRemote(options?: {
		preserveSessionId?: string;
		sendDispose?: boolean;
	}): void {
		if (!this.remoteWorkerUrl) return;
		const prevSessionId =
			options?.preserveSessionId ??
			(this.worker instanceof RemoteWorkerClient
				? this.worker.sessionId
				: undefined);
		if (
			options?.sendDispose !== false &&
			this.worker instanceof RemoteWorkerClient &&
			this.worker.isAlive
		) {
			try {
				this.sendToWorker(WIRE_OP.DISPOSE, { tabId: this.tabId });
			} catch {
				// ignore dispose send failure on closing socket
			}
			try {
				this.worker.close();
			} catch {
				// ignore close failure
			}
		}
		if (this.crashRecoveryTimer !== null) {
			clearTimeout(this.crashRecoveryTimer);
			this.crashRecoveryTimer = null;
		}
		this.stopWorkerHeartbeat();
		this.unregisterSlotDeath?.();
		this.unregisterSlotDeath = null;
		if (this.worker && this.workerMessageListener) {
			this.worker.removeEventListener?.('message', this.workerMessageListener);
			this.workerMessageListener = null;
		}
		if (this.worker && this.workerErrorListener) {
			(
				this.worker as PoolWorkerLike & {
					removeEventListener?: (
						type: string,
						fn: (ev: unknown) => void,
					) => void;
				}
			).removeEventListener?.('error', this.workerErrorListener);
			this.workerErrorListener = null;
		}
		if (this.inProcessRuntime) {
			try {
				this.inProcessRuntime.dispose();
			} catch {
				// ignore runtime dispose failure
			}
			this.inProcessRuntime = null;
		}
		if (this.ownsPool) {
			try {
				this.pool.dispose();
			} catch {
				// ignore pool dispose failure
			}
		}
		const clientOpts = prevSessionId ? { sessionId: prevSessionId } : undefined;
		if (this.remoteChildPool) {
			for (const child of this.children.values()) {
				try {
					child.dispose();
				} catch {
					// ignore child dispose failure during remote reset
				}
			}
			this.children.clear();
			this.childSenders.clear();
			this.pendingChildren.clear();
			this.deferredBlankChildren.clear();
			this.pendingChildWidgetMessages.clear();
			this.loadedChildNodeIds.clear();
			try {
				this.remoteChildPool.dispose();
			} catch {
				// ignore remote child pool dispose failure
			}
			this.remoteChildPool = new WorkerPool({
				workerFactory: () =>
					new RemoteWorkerClient(
						this.remoteWorkerUrl!,
						clientOpts,
					) as unknown as PoolWorkerLike,
			});
		}
		if (this.remoteSidecar) {
			try {
				this.remoteSidecar.terminate();
			} catch {
				// ignore sidecar terminate failure
			}
			this.remoteSidecar = null;
		}
		this.dialogBuffer = null;
		this.syncLayoutBuffer = null;
		this.viewport.setSyncLayoutActive(false);
		this.migratedToBrowser = false;
		this.remoteWorkerDirty = false;
		this.worker = null;
		this.workerReady = false;
		this.pool = new WorkerPool({
			workerFactory: () =>
				new RemoteWorkerClient(
					this.remoteWorkerUrl!,
					clientOpts,
				) as unknown as PoolWorkerLike,
		});
		this.ownsPool = true;
		this.useRealWorker = true;
	}

	private ensureRemoteWorker(): void {
		if (!this.remoteWorkerUrl || this.worker) return;
		this.handle = this.pool.acquire(this.tabId, this.siteKeyValue, {
			isolation: this.isolationValue,
			dedicated: true,
			origin: this.originValue,
		});
		this.worker = this.pool.getWorker(this.tabId);
		if (this.worker) {
			this.attachRealWorker(this.worker);
			this.workerSiteKey = this.siteKeyValue;
			if (this.lastViewportWidth > 0 && this.lastViewportHeight > 0) {
				this.sendToWorker(WIRE_OP.CUSTOM, {
					kind: 'VIEWPORT_RESIZE',
					type: 'VIEWPORT_RESIZE',
					width: this.lastViewportWidth,
					height: this.lastViewportHeight,
					dpr: this.lastViewportDpr,
					initial: true,
				});
			}
		}
	}

	private handleWorkerCrash(error: Error): void {
		if (this.disposed) return;
		this.stopWorkerHeartbeat();
		this.unregisterSlotDeath?.();
		this.unregisterSlotDeath = null;
		this.workerReady = false;
		if (this.worker && this.workerMessageListener) {
			this.worker.removeEventListener?.('message', this.workerMessageListener);
			this.workerMessageListener = null;
		}
		if (this.worker && this.workerErrorListener) {
			(
				this.worker as PoolWorkerLike & {
					removeEventListener?: (
						type: string,
						fn: (ev: unknown) => void,
					) => void;
				}
			).removeEventListener?.('error', this.workerErrorListener);
			this.workerErrorListener = null;
		}
		this.worker = null;
		this.workerSiteKey = '';
		this.pool.evictDeadSlot(this.tabId, error);
		for (const pending of this.pendingEvals.values()) {
			pending.reject(error);
		}
		this.pendingEvals.clear();
		this.viewport.setRenderBlocked(false);
		this.setLoading(false);
		const now = Date.now();
		if (now - this.lastCrashRecoveryAt > 60_000) {
			this.crashRecoveryCount = 0;
		}
		if (
			!this.disposed &&
			this.crashRecoveryCount < 3 &&
			isHttpUrl(this.urlValue) &&
			(this.fetchHtml || this.edgeBundleClient || this.remoteWorkerUrl)
		) {
			this.crashRecoveryCount += 1;
			this.lastCrashRecoveryAt = now;
			const backoffMs = [600, 1500, 3000][this.crashRecoveryCount - 1] ?? 3000;
			if (this.crashRecoveryTimer !== null) {
				clearTimeout(this.crashRecoveryTimer);
			}
			const targetUrl = this.urlValue;
			console.warn(
				`[ShadowFrame] Worker crashed (${error.message}); auto-recovering (${this.crashRecoveryCount}/3 in ${backoffMs}ms)`,
			);
			this.crashRecoveryTimer = setTimeout(() => {
				this.crashRecoveryTimer = null;
				if (this.disposed) return;
				void this.navigateInternal(targetUrl, undefined, 'replace').catch(
					(err) => {
						this.onError?.(err instanceof Error ? err : new Error(String(err)));
					},
				);
			}, backoffMs);
			return;
		}
		this.onError?.(error);
	}

	private clearCwsFallbackTimers(): void {
		for (const timer of this.cwsFallbackTimers) {
			clearTimeout(timer);
		}
		this.cwsFallbackTimers.clear();
	}

	private resetNavAbortController(): AbortSignal {
		this.clearCwsFallbackTimers();
		try {
			this.navAbortController?.abort();
		} catch {
			// Ignore abort listener errors.
		}
		this.navAbortController = new AbortController();
		return this.navAbortController.signal;
	}

	private detachWorkerForMigration(): void {
		this.stopWorkerHeartbeat();
		this.unregisterSlotDeath?.();
		this.unregisterSlotDeath = null;
		if (this.inProcessRuntime) {
			try {
				this.inProcessRuntime.dispose();
			} catch {
				// Ignore runtime dispose failure during teardown.
			}
			this.inProcessRuntime = null;
		} else {
			this.sendToWorker(WIRE_OP.DISPOSE, { tabId: this.tabId });
		}
		if (this.worker && this.workerMessageListener) {
			this.worker.removeEventListener?.('message', this.workerMessageListener);
			this.workerMessageListener = null;
		}
		if (this.worker && this.workerErrorListener) {
			(
				this.worker as PoolWorkerLike & {
					removeEventListener?: (
						type: string,
						fn: (ev: unknown) => void,
					) => void;
				}
			).removeEventListener?.('error', this.workerErrorListener);
			this.workerErrorListener = null;
		}
		try {
			this.handle.dispose();
		} catch {
			// Ignore handle dispose failure during teardown.
		}
	}

	private migrateWorkerToSite(nextSiteKey: string, nextOrigin: string): void {
		if (this.disposed || this.pool.isDisposed) return;
		this.detachWorkerForMigration();
		this.workerSiteKey = nextSiteKey;
		this.handle = this.pool.acquire(this.tabId, nextSiteKey, {
			isolation: this.isolationValue,
			dedicated: this.dedicatedValue,
			origin: nextOrigin,
		});
		this.worker = this.pool.getWorker(this.tabId);
		if (this.useRealWorker && this.worker) {
			this.attachRealWorker(this.worker);
		} else {
			this.inProcessRuntime = this.createInProcessRuntime();
			this.sendToWorker(WIRE_OP.INIT, this.buildInitPayload(nextOrigin));
		}
	}

	get url(): string {
		return this.urlValue;
	}

	get title(): string {
		return this.titleValue;
	}

	get icon(): string | null {
		return this.iconValue;
	}

	get description(): string | null {
		return this.descriptionValue;
	}

	get themeColor(): string | null {
		return this.themeColorValue;
	}

	get pageColorScheme(): string | null {
		return this.pageColorSchemeValue;
	}

	async fetchBinary(url: string): Promise<WorkerBinaryFetchResult | null> {
		if (!this.fetchBinaryResource || this.disposed) return null;
		return this.fetchBinaryResource(url, { method: 'GET' });
	}

	get loading(): boolean {
		return this.loadingValue;
	}

	get origin(): string {
		return this.originValue;
	}

	get siteKey(): string {
		return this.siteKeyValue;
	}

	get isolation(): WorkerIsolationMode {
		return this.isolationValue;
	}

	get workerId(): number | null {
		return this.handle.workerId;
	}

	get canGoBack(): boolean {
		return this.historyIndex > 0;
	}

	get canGoForward(): boolean {
		return (
			this.historyIndex >= 0 &&
			this.historyIndex < this.historyEntries.length - 1
		);
	}

	get historyStack(): ShadowHistoryStack {
		return {
			entries: this.historyEntries.slice(),
			index: this.historyIndex,
			canGoBack: this.canGoBack,
			canGoForward: this.canGoForward,
			back: () => this.back(),
			forward: () => this.forward(),
			reload: () => this.reload(),
		};
	}

	get childFrames(): ReadonlyMap<number, ShadowFrameChildRecord> {
		return this.children;
	}

	get wireStats(): ShadowFrameWireStats {
		return { ...this.stats };
	}

	getChildFrame(nodeId: number): ShadowFrameChildRecord | undefined {
		return this.children.get(nodeId);
	}

	private setLoading(loading: boolean): void {
		if (this.loadingValue === loading) return;
		this.loadingValue = loading;
		this.onLoadStateChange?.(loading);
	}

	private recordHistory(url: string, mode: 'push' | 'replace' | 'none'): void {
		if (mode === 'none') return;
		if (mode === 'replace') {
			if (this.historyIndex >= 0) {
				this.historyEntries[this.historyIndex] = url;
			} else {
				this.historyEntries.push(url);
				this.historyIndex = 0;
			}
			return;
		}
		if (this.historyIndex < this.historyEntries.length - 1) {
			this.historyEntries = this.historyEntries.slice(0, this.historyIndex + 1);
		}
		if (this.historyEntries[this.historyIndex] !== url) {
			this.historyEntries.push(url);
			this.historyIndex = this.historyEntries.length - 1;
		}
	}

	private abortActiveStreamFetches(): void {
		for (const ctrl of this.activeStreamFetchAborts.values()) {
			try {
				ctrl.abort();
			} catch {
				// Ignore abort listener errors during navigation/stop/dispose.
			}
		}
		this.activeStreamFetchAborts.clear();
	}

	private resetPageStateForNavigation(preserveWsHandoffs = false): void {
		this.abortActiveStreamFetches();
		for (const pending of this.pendingEvals.values()) {
			pending.reject(new Error('ShadowFrame navigated'));
		}
		this.pendingEvals.clear();
		for (const ws of this.webSockets.values()) {
			try {
				ws.close(1001, 'navigate');
			} catch {
				// Ignore socket close errors during navigation.
			}
		}
		this.webSockets.clear();
		if (!preserveWsHandoffs) {
			this.pendingWsHandoffs.clear();
		}
		for (const child of this.children.values()) {
			try {
				child.dispose();
			} catch {
				// Ignore child dispose errors during navigation.
			}
		}
		this.children.clear();
		this.childSenders.clear();
		this.pendingChildren.clear();
		this.deferredBlankChildren.clear();
		this.pendingChildWidgetMessages.clear();
		this.loadedChildNodeIds.clear();
		if (this.remoteChildPool && this.remoteWorkerUrl) {
			const prevChildSessionId =
				this.worker instanceof RemoteWorkerClient
					? this.worker.sessionId
					: undefined;
			const childClientOpts = prevChildSessionId
				? { sessionId: prevChildSessionId }
				: undefined;
			try {
				this.remoteChildPool.dispose();
			} catch {
				// ignore remote child pool dispose failure
			}
			this.remoteChildPool = new WorkerPool({
				workerFactory: () =>
					new RemoteWorkerClient(
						this.remoteWorkerUrl!,
						childClientOpts,
					) as unknown as PoolWorkerLike,
			});
		}
		this.clearAssetBlobCache();
		this.viewport.resetForNavigation(this.urlValue);
	}

	private loadHTMLInternal(
		html: string,
		url: string | undefined,
		recordMode: 'push' | 'replace' | 'none',
		ssrState?: StateHydratePayload,
		options?: {
			preserveWsHandoffs?: boolean;
			preHtmlEntries?: PageBundleEntry[];
		},
	): void {
		if (this.disposed) return;
		const wasLoaded = this.hasLoadedHtml;
		this.hasLoadedHtml = true;
		const prevUrl = this.urlValue;
		const prevThemeColor = this.themeColorValue;
		if (url) {
			this.urlValue = url;
			this.originValue = originOf(url);
			this.siteKeyValue = extractSchemefulSite(url);
			this.viewport.setBaseUrl(url);
			this.recordHistory(url, recordMode);
		} else if (this.historyEntries.length === 0) {
			this.recordHistory(this.urlValue, 'push');
		}
		if (
			wasLoaded ||
			this.activeBlobUrls.size > 0 ||
			this.assetBlobCache.size > 0
		) {
			this.resetPageStateForNavigation(Boolean(options?.preserveWsHandoffs));
		}
		if (this.siteKeyValue !== this.workerSiteKey) {
			this.migrateWorkerToSite(this.siteKeyValue, this.originValue);
		}
		if (options?.preHtmlEntries && options.preHtmlEntries.length > 0) {
			for (const buffered of options.preHtmlEntries) {
				this.hydrateEdgeBundleEntry(buffered);
			}
			options.preHtmlEntries.length = 0;
		}
		if (this.lastViewportWidth > 0 && this.lastViewportHeight > 0) {
			this.sendToWorker(WIRE_OP.CUSTOM, {
				kind: 'VIEWPORT_RESIZE',
				type: 'VIEWPORT_RESIZE',
				width: this.lastViewportWidth,
				height: this.lastViewportHeight,
				dpr: this.lastViewportDpr,
				initial: true,
			});
		}
		this.titleValue = '';
		this.iconValue = null;
		this.descriptionValue = null;
		this.themeColorValue = null;
		this.pageColorSchemeValue = null;
		this.viewport.setPageColorScheme(null);
		if (prevThemeColor !== null) {
			this.onThemeColorChange?.(null);
		}
		if (this.urlValue !== prevUrl) {
			this.onUrlChange?.(this.urlValue);
		}
		const initialLocalStorage = this.readOriginLocalStorageSeed(
			this.originValue,
		);
		const loadMsg: Record<string, unknown> = {
			html,
			url: this.urlValue,
			initialCookies: this.currentCookies,
		};
		if (initialLocalStorage) loadMsg.initialLocalStorage = initialLocalStorage;
		if (ssrState) loadMsg.ssrState = ssrState;
		this.sendToWorker(WIRE_OP.LOAD_HTML, loadMsg);
		if (!html.trim()) {
			this.viewport.setRenderBlocked(false);
		}
	}

	/** Loads HTML into the worker's VirtualDocument and flushes mutations to the closed ShadowRoot. */
	loadHTML(html: string, url?: string): void {
		this.navGeneration += 1;
		this.resetNavAbortController();
		this.clearPreloadedEdgeResources();
		this.activeBundleManifest.clear();
		this.activeBundleManifestReceived = false;
		this.flushManifestWaiters(true);
		this.flushEdgeBundleWaiters();
		this.loadHTMLInternal(html, url, 'push');
	}

	/** Cancels any in-flight navigation/subresource fetches and marks the frame idle. */
	stop(): void {
		if (this.disposed) return;
		this.navGeneration += 1;
		this.resetNavAbortController();
		this.abortActiveStreamFetches();
		this.clearPreloadedEdgeResources();
		this.activeBundleManifest.clear();
		this.activeBundleManifestReceived = false;
		this.flushManifestWaiters(true);
		this.clearAssetBlobCache();
		for (const pending of this.pendingEvals.values()) {
			pending.reject(new Error('ShadowFrame stopped'));
		}
		this.pendingEvals.clear();
		if (this.remoteWorkerUrl && this.worker instanceof RemoteWorkerClient) {
			this.resetMigrationToRemote({ sendDispose: true });
			this.ensureRemoteWorker();
		}
		this.viewport.setRenderBlocked(false);
		this.setLoading(false);
	}

	/** Re-measures the host viewport container and syncs dimensions to the worker. */
	notifyViewportResize(): void {
		if (this.disposed) return;
		this.viewport.notifyViewportResize();
	}

	/** Explicitly sets the viewport dimensions, rescoping `@media` sheets and syncing to the worker. */
	setViewportSize(width: number, height: number, dpr?: number): void {
		if (this.disposed) return;
		this.viewport.setViewportSize(width, height, dpr);
	}

	/** Applies or clears scoped cosmetic CSS inside the viewport's ShadowRoot. */
	setCosmeticCss(css: string): void {
		if (this.disposed) return;
		this.viewport.setCosmeticCss(css);
	}

	setCosmeticProcedural(rawFilters: string[], pagePath = ''): void {
		if (this.disposed) return;
		this.viewport.setCosmeticProcedural(rawFilters, pagePath);
	}

	private rebuildCosmeticCss(): void {
		if (this.disposed) return;
		let css = '';
		const base = this.cosmeticBaseRules;
		for (let i = 0; i < base.length; i++) {
			css = i === 0 ? base[0] : `${css}\n${base[i]}`;
		}
		for (const sel of this.cosmeticClassIdSelectors) {
			css = css
				? `${css}\n${sel}{display:none!important}`
				: `${sel}{display:none!important}`;
		}
		this.viewport.setCosmeticCss(css);
	}

	private pagePathOf(url: string): string {
		const origin = fastCanonicalOrigin(url);
		if (origin !== null) {
			const start = origin.length;
			const len = url.length;
			if (start === len) return '/';
			if (url.charCodeAt(start) === 47) {
				let end = len;
				let inQuery = false;
				let ok = true;
				for (let i = start; i < len; i++) {
					const c = url.charCodeAt(i);
					if (c === 35) {
						end = i;
						break;
					}
					if (
						c <= 32 ||
						c >= 127 ||
						c === 34 ||
						c === 37 ||
						c === 39 ||
						c === 60 ||
						c === 62 ||
						c === 92 ||
						c === 96 ||
						c === 123 ||
						c === 125
					) {
						ok = false;
						break;
					}
					if (c === 63) {
						inQuery = true;
						continue;
					}
					if (!inQuery && c === 46 && url.charCodeAt(i - 1) === 47) {
						const next = i + 1 < len ? url.charCodeAt(i + 1) : 0;
						if (next === 0 || next === 47 || next === 63 || next === 35) {
							ok = false;
							break;
						}
						if (next === 46) {
							const next2 = i + 2 < len ? url.charCodeAt(i + 2) : 0;
							if (next2 === 0 || next2 === 47 || next2 === 63 || next2 === 35) {
								ok = false;
								break;
							}
						}
					}
				}
				if (ok && url.charCodeAt(end - 1) !== 63) {
					return url.slice(start, end);
				}
			}
		}
		try {
			const u = new URL(url);
			return u.pathname + u.search;
		} catch {
			return '';
		}
	}

	private async applyAdblockForHtml(
		html: string,
		finalUrl: string,
		navGen: number,
		navSignal: AbortSignal,
	): Promise<string> {
		if (!this.getAdblockPage || !isHttpUrl(finalUrl)) return html;
		let page: {
			hide?: string[];
			procedural?: string[];
			script?: string;
			exceptions?: string[];
			generichide?: boolean;
		} | null;
		try {
			page = await this.getAdblockPage(finalUrl);
		} catch {
			return html;
		}
		if (this.disposed || navGen !== this.navGeneration || navSignal.aborted) {
			return html;
		}
		const rules: string[] = [];
		if (page?.hide?.length) {
			for (const sel of page.hide) {
				rules.push(`${sel}{display:none!important}`);
			}
		}
		if (page?.procedural?.length) {
			for (const raw of page.procedural) {
				try {
					const f = JSON.parse(raw) as {
						selector?: { type?: string; arg?: string }[];
						action?: { type?: string; arg?: string };
					};
					if (
						f &&
						typeof f === 'object' &&
						f.action?.type === 'style' &&
						f.action.arg &&
						Array.isArray(f.selector) &&
						f.selector.length === 1 &&
						f.selector[0]?.type === 'css-selector' &&
						f.selector[0].arg
					) {
						rules.push(`${f.selector[0].arg}{${f.action.arg}}`);
					}
				} catch {
					// Skip malformed procedural JSON entries.
				}
			}
		}
		this.cosmeticNavSeq += 1;
		this.cosmeticBaseRules = rules;
		this.cosmeticExceptions = page?.exceptions ?? [];
		this.cosmeticGenerichide = Boolean(page?.generichide);
		this.cosmeticClassIdSelectors.clear();
		this.viewport.resetCosmeticClassIdState();
		this.rebuildCosmeticCss();
		this.setCosmeticProcedural(
			page?.procedural ?? [],
			this.pagePathOf(finalUrl),
		);
		if (page?.script) {
			return injectAdblockScript(html, page.script);
		}
		return html;
	}

	/** Pushes a Chrome Web Store management event (`onInstalled`, `onUninstalled`, etc.) to the worker. */
	emitWebStoreEvent(event: string, detail: unknown): void {
		if (this.disposed) return;
		this.sendToWorker(WIRE_OP.CUSTOM, {
			kind: 'WEBSTORE_EVENT',
			type: 'WEBSTORE_EVENT',
			event,
			detail,
		});
	}

	/**
	 * Writes, removes (`value === null`), or clears (`key === null`) an entry in
	 * the frame's partitioned `localStorage` for `targetOrigin` (defaults to the
	 * frame's current origin), surviving guest `delete window.localStorage` and
	 * persisting across subsequent navigations.
	 */
	writeOriginLocalStorage(
		key: string | null,
		value: string | null,
		targetOrigin = this.originValue,
	): void {
		if (this.disposed || !targetOrigin || targetOrigin === 'null') return;
		this.recordLocalStorageEntry(targetOrigin, key, value);
		this.onLocalStorageChange?.(targetOrigin, key, value);
		this.sendToWorker(WIRE_OP.CUSTOM, {
			kind: 'LOCAL_STORAGE_WRITE',
			type: 'LOCAL_STORAGE_WRITE',
			origin: targetOrigin,
			key,
			value,
		});
	}

	/** Reads a cached `localStorage` entry for `targetOrigin` on the host side. */
	readOriginLocalStorage(
		key: string,
		targetOrigin = this.originValue,
	): string | null {
		if (!targetOrigin || targetOrigin === 'null') return null;
		this.readOriginLocalStorageSeed(targetOrigin);
		return this.localStorageCache.get(targetOrigin)?.get(String(key)) ?? null;
	}

	private sendViewportResize(
		width: number,
		height: number,
		dpr?: number,
	): void {
		if (this.disposed || width <= 0 || height <= 0) return;
		const nextDpr =
			typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0
				? dpr
				: this.lastViewportDpr;
		if (
			width === this.lastViewportWidth &&
			height === this.lastViewportHeight &&
			nextDpr === this.lastViewportDpr
		) {
			return;
		}
		this.lastViewportWidth = width;
		this.lastViewportHeight = height;
		this.lastViewportDpr = nextDpr;
		const resizeMsg: Record<string, unknown> = {
			kind: 'VIEWPORT_RESIZE',
			type: 'VIEWPORT_RESIZE',
			width,
			height,
			dpr: this.lastViewportDpr,
		};
		if (this.navGeneration === 0) resizeMsg.initial = true;
		this.sendToWorker(WIRE_OP.CUSTOM, resizeMsg);
	}

	private async navigateInternal(
		url: string,
		init: ShadowNavigateInit | undefined,
		historyMode: 'push' | 'replace' | 'none',
		redirectDepth = 0,
	): Promise<void> {
		if (this.disposed) return;
		if (isJavascriptUrl(String(url ?? ''))) return;
		const myNavGen = ++this.navGeneration;
		if (this.crashRecoveryTimer !== null) {
			clearTimeout(this.crashRecoveryTimer);
			this.crashRecoveryTimer = null;
		}
		this.migrationBounceCount = 0;
		const navSignal = this.resetNavAbortController();
		if (init?.signal) {
			if (init.signal.aborted) {
				this.navAbortController?.abort();
				return;
			}
			init.signal.addEventListener(
				'abort',
				() => {
					if (myNavGen === this.navGeneration) {
						this.navAbortController?.abort();
					}
				},
				{ once: true },
			);
		}
		const trimmed = String(url ?? '').trim();
		if (
			!trimmed ||
			trimmed === 'about:blank' ||
			trimmed === 'about:srcdoc' ||
			isAboutUrl(trimmed)
		) {
			if (this.migratedToBrowser) {
				this.resetMigrationToRemote();
			}
			const localUrl = trimmed || 'about:blank';
			this.onWillNavigate?.(localUrl, Boolean(init?.userInitiated));
			this.clearAssetBlobCache();
			this.loadHTMLInternal(
				'<!doctype html><html><head></head><body></body></html>',
				localUrl,
				historyMode,
			);
			this.viewport.setRenderBlocked(false);
			this.setLoading(false);
			return;
		}
		if (this.remoteWorkerUrl) {
			if (
				this.migratedToBrowser ||
				this.remoteWorkerDirty ||
				this.hasLoadedHtml ||
				(this.worker instanceof RemoteWorkerClient && !this.worker.isAlive)
			) {
				this.resetMigrationToRemote({ sendDispose: true });
			}
			for (const pending of this.pendingEvals.values()) {
				pending.reject(new Error('ShadowFrame navigated'));
			}
			this.pendingEvals.clear();
			const prevUrl = this.urlValue;
			this.onWillNavigate?.(url, Boolean(init?.userInitiated));
			this.clearPreloadedEdgeResources();
			this.activeBundleManifest.clear();
			this.activeBundleManifestReceived = false;
			this.flushManifestWaiters(true);
			this.acceptedReadyMeta = null;
			this.rejectedReadyReason = null;
			this.urlValue = trimmed;
			this.originValue = originOf(trimmed);
			this.siteKeyValue = extractSchemefulSite(trimmed);
			this.viewport.setBaseUrl(trimmed);
			this.resetPageStateForNavigation();
			this.recordHistory(trimmed, historyMode);
			if (trimmed !== prevUrl) {
				this.onUrlChange?.(
					trimmed,
					historyMode === 'replace' ? { replace: true } : undefined,
				);
			}
			this.setLoading(true);
			// Open the remote worker WebSocket before awaiting getAdblockPage so
			// TCP/TLS/WS handshake overlaps with the async blocker lookup.
			this.ensureRemoteWorker();
			let adblockEnabled = false;
			let adblockScript: string | undefined;
			if (this.getAdblockPage && isHttpUrl(trimmed)) {
				let page: {
					hide?: string[];
					procedural?: string[];
					script?: string;
					exceptions?: string[];
					generichide?: boolean;
				} | null;
				try {
					page = await this.getAdblockPage(trimmed);
				} catch {
					page = null;
				}
				if (
					this.disposed ||
					myNavGen !== this.navGeneration ||
					navSignal.aborted
				) {
					return;
				}
				if (page) {
					adblockEnabled = true;
					const rules: string[] = [];
					if (page.hide?.length) {
						for (const sel of page.hide) {
							rules.push(`${sel}{display:none!important}`);
						}
					}
					if (page.procedural?.length) {
						for (const raw of page.procedural) {
							try {
								const f = JSON.parse(raw) as {
									selector?: { type?: string; arg?: string }[];
									action?: { type?: string; arg?: string };
								};
								if (
									f &&
									typeof f === 'object' &&
									f.action?.type === 'style' &&
									f.action.arg &&
									Array.isArray(f.selector) &&
									f.selector.length === 1 &&
									f.selector[0]?.type === 'css-selector' &&
									f.selector[0].arg
								) {
									rules.push(`${f.selector[0].arg}{${f.action.arg}}`);
								}
							} catch {
								// Skip malformed procedural JSON entries.
							}
						}
					}
					this.cosmeticNavSeq += 1;
					this.cosmeticBaseRules = rules;
					this.cosmeticExceptions = page.exceptions ?? [];
					this.cosmeticGenerichide = Boolean(page.generichide);
					this.cosmeticClassIdSelectors.clear();
					this.viewport.resetCosmeticClassIdState();
					if (rules.length > 0) {
						this.rebuildCosmeticCss();
					}
					this.setCosmeticProcedural(
						page.procedural ?? [],
						this.pagePathOf(trimmed),
					);
					if (page.script) {
						adblockScript = page.script;
					}
				} else {
					this.cosmeticNavSeq += 1;
					this.cosmeticBaseRules = [];
					this.cosmeticExceptions = [];
					this.cosmeticGenerichide = false;
					this.cosmeticClassIdSelectors.clear();
					this.viewport.resetCosmeticClassIdState();
					this.setCosmeticCss('');
					this.setCosmeticProcedural([]);
				}
			}
			this.ensureRemoteWorker();
			this.remoteWorkerDirty = true;
			this.lastAdblockEnabled = adblockEnabled;
			this.lastAdblockScript = adblockScript;
			const initHeaders = init?.headers;
			const navMsg: Record<string, unknown> = {
				kind: 'REMOTE_NAVIGATE',
				type: 'REMOTE_NAVIGATE',
				tabId: this.tabId,
				url: trimmed,
				method: init?.method,
				body: init?.body,
				headers: initHeaders,
				contentType:
					initHeaders?.['content-type'] ?? initHeaders?.['Content-Type'],
				adblockEnabled,
			};
			if (adblockScript) navMsg.adblockScript = adblockScript;
			this.sendToWorker(WIRE_OP.CUSTOM, navMsg);
			return;
		}
		if (!this.fetchHtml && !this.edgeBundleClient) {
			throw new Error(
				'ShadowFrame.navigate() requires a fetchHtml loader option',
			);
		}
		const prevUrl = this.urlValue;
		this.onWillNavigate?.(url, Boolean(init?.userInitiated));
		for (const pending of this.pendingEvals.values()) {
			pending.reject(new Error('ShadowFrame navigated'));
		}
		this.pendingEvals.clear();
		this.clearPreloadedEdgeResources();
		this.activeBundleManifest.clear();
		this.activeBundleManifestReceived = false;
		this.flushManifestWaiters(true);
		this.pendingWsHandoffs.clear();
		this.acceptedReadyMeta = null;
		this.rejectedReadyReason = null;
		this.clearAssetBlobCache();
		this.urlValue = url;
		this.originValue = originOf(url);
		this.siteKeyValue = extractSchemefulSite(url);
		this.viewport.setBaseUrl(url);
		this.recordHistory(url, historyMode);
		if (url !== prevUrl) {
			this.onUrlChange?.(
				url,
				historyMode === 'replace' ? { replace: true } : undefined,
			);
		}
		// Pre-migrate or retag the worker BEFORE awaiting fetchHtml so the old
		// site's worker is torn down immediately and the new worker boots in
		// parallel with the network fetch (instead of sequentially after it).
		if (this.siteKeyValue !== this.workerSiteKey) {
			if (
				!this.hasLoadedHtml &&
				(this.workerSiteKey === 'null' ||
					this.workerSiteKey === 'about:blank') &&
				this.pool.retagVirginTab(
					this.tabId,
					this.siteKeyValue,
					this.originValue,
				)
			) {
				this.workerSiteKey = this.siteKeyValue;
			} else {
				this.migrateWorkerToSite(this.siteKeyValue, this.originValue);
			}
		}
		this.setLoading(true);
		let pendingRedirectUrl: string | null = null;
		try {
			const fetchInit: ShadowNavigateInit = init
				? { ...init, signal: navSignal }
				: { signal: navSignal };
			const methodUpper = upperMethod(fetchInit.method);
			if (
				this.edgeBundleClient &&
				!this.edgeBundleClient.isBackedOff() &&
				methodUpper === 'GET' &&
				isHttpOrHttps(url)
			) {
				let htmlLoaded = false;
				let bundleRedirectUrl: string | null = null;
				const hedgeState: {
					winner: 'none' | 'bundle' | 'hedge';
					timer: ReturnType<typeof setTimeout> | null;
					promise: Promise<void> | null;
					error: unknown;
					failed: boolean;
				} = {
					winner: 'none',
					timer: null,
					promise: null,
					error: null,
					failed: false,
				};
				const bundleAbort = new AbortController();
				const hedgeAbort = new AbortController();
				const onNavAbortForHedge = () => {
					try {
						bundleAbort.abort();
					} catch {
						// Ignore abort listener errors.
					}
					try {
						hedgeAbort.abort();
					} catch {
						// Ignore abort listener errors.
					}
				};
				if (navSignal.aborted) {
					onNavAbortForHedge();
				} else {
					navSignal.addEventListener('abort', onNavAbortForHedge, {
						once: true,
					});
				}
				const clearHedgeTimer = () => {
					if (hedgeState.timer !== null) {
						clearTimeout(hedgeState.timer);
						hedgeState.timer = null;
					}
				};
				const isHedgeWinner = () => hedgeState.winner === 'hedge';
				const claimBundleWin = () => {
					if (hedgeState.winner === 'none') {
						hedgeState.winner = 'bundle';
					}
					clearHedgeTimer();
					if (!hedgeAbort.signal.aborted) {
						try {
							hedgeAbort.abort();
						} catch {
							// Ignore abort listener errors.
						}
					}
				};
				const applyFetchedHtml = async (
					raw: string | { html: string; url?: string; cookies?: string },
				): Promise<void> => {
					const html = typeof raw === 'string' ? raw : String(raw?.html ?? '');
					const finalUrl =
						typeof raw === 'object' &&
						raw &&
						typeof raw.url === 'string' &&
						raw.url
							? raw.url
							: url;
					if (
						typeof raw === 'object' &&
						raw &&
						typeof raw.cookies === 'string'
					) {
						this.currentCookies = raw.cookies;
					}
					if (
						finalUrl !== url &&
						this.historyIndex >= 0 &&
						this.historyEntries[this.historyIndex] === url
					) {
						this.historyEntries[this.historyIndex] = finalUrl;
					}
					const preparedHtml = await this.applyAdblockForHtml(
						html,
						finalUrl,
						myNavGen,
						navSignal,
					);
					if (
						this.disposed ||
						myNavGen !== this.navGeneration ||
						navSignal.aborted
					) {
						return;
					}
					this.loadHTMLInternal(preparedHtml, finalUrl, 'none');
				};
				const startHedgeFetch = () => {
					if (
						hedgeState.promise ||
						!this.fetchHtml ||
						hedgeState.winner !== 'none' ||
						htmlLoaded ||
						this.disposed ||
						myNavGen !== this.navGeneration ||
						navSignal.aborted
					) {
						return;
					}
					const fetcher = this.fetchHtml;
					hedgeState.promise = (async () => {
						try {
							const raw = await fetcher(url, {
								...fetchInit,
								signal: hedgeAbort.signal,
							});
							if (
								this.disposed ||
								myNavGen !== this.navGeneration ||
								navSignal.aborted ||
								hedgeAbort.signal.aborted ||
								hedgeState.winner === 'bundle' ||
								htmlLoaded
							) {
								return;
							}
							hedgeState.winner = 'hedge';
							htmlLoaded = true;
							clearHedgeTimer();
							if (!bundleAbort.signal.aborted) {
								try {
									bundleAbort.abort();
								} catch {
									// Ignore abort listener errors.
								}
							}
							if (this.activeEdgeBundleNavGen === myNavGen) {
								this.activeEdgeBundleNavGen = -1;
								this.activeBundleManifestReceived = true;
								this.flushManifestWaiters();
								this.flushEdgeBundleWaiters();
							}
							await applyFetchedHtml(raw);
						} catch (err) {
							if (
								!this.disposed &&
								myNavGen === this.navGeneration &&
								!navSignal.aborted &&
								!hedgeAbort.signal.aborted &&
								hedgeState.winner === 'none'
							) {
								hedgeState.error = err;
								hedgeState.failed = true;
							}
						}
					})();
				};
				let bundleTopUrl = url;
				const preHtmlEntries: PageBundleEntry[] = [];
				this.activeEdgeBundleNavGen = myNavGen;
				const extractSetCookies = (
					headers: ReadonlyArray<readonly [string, string]>,
				): string[] => {
					const out: string[] = [];
					for (let i = 0; i < headers.length; i++) {
						const h = headers[i];
						if (isSetCookieHeader(h[0]) && h[1]) {
							out.push(h[1]);
						}
					}
					return out;
				};
				const extractVisibleCookiePairs = (setCookies: string[]): string[] => {
					const pairs: string[] = [];
					const nowMs = Date.now();
					for (let c = 0; c < setCookies.length; c++) {
						const raw = setCookies[c];
						const crIdx = raw.indexOf('\r');
						const lfIdx = raw.indexOf('\n');
						const line =
							crIdx === -1
								? lfIdx === -1
									? raw
									: raw.slice(0, lfIdx)
								: lfIdx === -1
									? raw.slice(0, crIdx)
									: raw.slice(0, crIdx < lfIdx ? crIdx : lfIdx);
						const len = line.length;
						const firstSemi = line.indexOf(';');
						const first = (
							firstSemi === -1 ? line : line.slice(0, firstSemi)
						).trim();
						if (!first || !first.includes('=')) continue;
						let isHttpOnly = false;
						let maxAge: number | null = null;
						let expiresMs: number | null = null;
						if (firstSemi !== -1) {
							let start = firstSemi + 1;
							while (start < len) {
								const semi = line.indexOf(';', start);
								const end = semi === -1 ? len : semi;
								const attr = line.slice(start, end).trim();
								if (attr) {
									const eq = attr.indexOf('=');
									const key = (eq < 0 ? attr : attr.slice(0, eq))
										.trim()
										.toLowerCase();
									if (key === 'httponly') {
										isHttpOnly = true;
										break;
									}
									if (key === 'max-age') {
										const val = eq < 0 ? '' : attr.slice(eq + 1).trim();
										if (isSignedIntDigits(val)) maxAge = parseInt(val, 10);
									} else if (key === 'expires') {
										const val = eq < 0 ? '' : attr.slice(eq + 1).trim();
										const t = parseShadowCookieDateCached(val);
										if (Number.isFinite(t)) expiresMs = t;
									}
								}
								if (semi === -1) break;
								start = semi + 1;
							}
						}
						if (isHttpOnly) continue;
						if (maxAge !== null) {
							if (maxAge <= 0) continue;
						} else if (expiresMs !== null && expiresMs <= nowMs) {
							continue;
						}
						pairs.push(first);
					}
					return pairs;
				};
				const applySubresourceCookies = async (
					entry: PageBundleEntry,
				): Promise<void> => {
					if (!this.onSetCookies || !entry.finalUrl) return;
					const subCookies = extractSetCookies(entry.headers);
					if (subCookies.length === 0) return;
					await this.onSetCookies(entry.finalUrl, subCookies, {
						isTopLevel: false,
						topUrl: bundleTopUrl,
					});
				};
				try {
					const bundleHeaders: Record<string, string> = fetchInit.headers
						? { ...fetchInit.headers }
						: {};
					const vw =
						this.lastViewportWidth > 0
							? this.lastViewportWidth
							: (this.hostEnv?.screen?.width ?? 1280);
					const vh =
						this.lastViewportHeight > 0
							? this.lastViewportHeight
							: (this.hostEnv?.screen?.height ?? 720);
					const vdpr =
						this.lastViewportDpr > 0
							? this.lastViewportDpr
							: (this.hostEnv?.devicePixelRatio ?? 1);
					const sw = this.hostEnv?.screen?.width ?? vw;
					const sh = this.hostEnv?.screen?.height ?? vh;
					const lowerKeys = new Set<string>();
					for (const k in bundleHeaders) {
						if (Object.prototype.hasOwnProperty.call(bundleHeaders, k)) {
							lowerKeys.add(k.toLowerCase());
						}
					}
					const uad = this.hostEnv?.userAgentData;
					let secChUa: string | undefined;
					if (Array.isArray(uad?.brands) && uad.brands.length > 0) {
						let s = '';
						const brands = uad.brands;
						for (let i = 0; i < brands.length; i++) {
							const b = brands[i];
							if (i > 0) s += ', ';
							s += `"${stripQuotes(b.brand)}";v="${stripQuotes(b.version)}"`;
						}
						secChUa = s;
					}
					const secChUaMobile =
						typeof uad?.mobile === 'boolean'
							? uad.mobile
								? '?1'
								: '?0'
							: undefined;
					const secChUaPlatform =
						typeof uad?.platform === 'string' && uad.platform
							? `"${stripQuotes(uad.platform)}"`
							: undefined;
					let acceptLanguage = this.hostEnv?.language;
					const langs = this.hostEnv?.languages;
					if (langs && langs.length > 0) {
						const n = langs.length < 6 ? langs.length : 6;
						let s = langs[0];
						for (let i = 1; i < n; i++) {
							s += `,${langs[i]}${ACCEPT_LANG_Q[i]}`;
						}
						acceptLanguage = s;
					}
					const identityInput: Parameters<
						typeof buildBrowserIdentityHeaders
					>[0] = {
						userAgent: this.hostEnv?.userAgent,
						acceptLanguage,
					};
					if (secChUa) identityInput.secChUa = secChUa;
					if (secChUaMobile) identityInput.secChUaMobile = secChUaMobile;
					if (secChUaPlatform) identityInput.secChUaPlatform = secChUaPlatform;
					if (this.hostEnv?.colorScheme)
						identityInput.colorScheme = this.hostEnv.colorScheme;
					identityInput.viewportWidth = vw;
					identityInput.viewportHeight = vh;
					identityInput.dpr = vdpr;
					identityInput.screenWidth = sw;
					identityInput.screenHeight = sh;
					const identityHeaders = buildBrowserIdentityHeaders(identityInput);
					for (let i = 0; i < identityHeaders.length; i++) {
						const h = identityHeaders[i];
						const hk = h[0];
						const lk = hk.toLowerCase();
						if (!lowerKeys.has(lk)) {
							bundleHeaders[hk] = h[1];
							lowerKeys.add(lk);
						}
					}
					if (!lowerKeys.has('x-stomp-viewport')) {
						const vpHeaders = buildViewportRequestHeaders({
							width: vw,
							height: vh,
							dpr: vdpr,
							screenWidth: sw,
							screenHeight: sh,
							colorScheme: this.hostEnv?.colorScheme,
							reducedMotion: this.hostEnv?.reducedMotion,
							prefersReducedTransparency:
								this.hostEnv?.prefersReducedTransparency,
						});
						for (let i = 0; i < vpHeaders.length; i++) {
							const h = vpHeaders[i];
							const hk = h[0];
							const lk = hk.toLowerCase();
							if (!lowerKeys.has(lk)) {
								bundleHeaders[hk] = h[1];
								lowerKeys.add(lk);
							}
						}
					}
					const hasCookieHeader = lowerKeys.has('cookie');
					if (!hasCookieHeader && this.getRequestCookies) {
						const reqCookies = await this.getRequestCookies(url);
						if (reqCookies) {
							bundleHeaders['Cookie'] = reqCookies;
						}
					}
					if (
						this.disposed ||
						myNavGen !== this.navGeneration ||
						navSignal.aborted
					) {
						return;
					}
					let pendingSsrSnapshot: {
						entry: PageBundleEntry;
						payload: DomSnapshotPayload | null;
					} | null = null;
					let pendingSsrState: StateHydratePayload | null = null;
					let pendingSsrStateBytes: Uint8Array | null = null;
					let pendingReadyMarker: Uint8Array | null = null;

					const flushPendingSsrSnapshot = async (): Promise<void> => {
						if (htmlLoaded || isHedgeWinner() || !pendingSsrSnapshot) return;
						const snap = pendingSsrSnapshot;
						let state = pendingSsrState;
						pendingSsrSnapshot = null;
						if (pendingReadyMarker) {
							// A ready-state snapshot paints only when its marker, size caps
							// and digest check out. Verify before parsing JSON so tampered
							// payloads fail cleanly and load the plain HTML fallback.
							const marker = pendingReadyMarker;
							pendingReadyMarker = null;
							const verdict = await verifyReadyBundle(
								marker,
								snap.entry.payload,
								pendingSsrStateBytes ?? EMPTY_BYTES,
							);
							if (!verdict.ok) {
								this.rejectedReadyReason = verdict.reason;
								pendingSsrState = null;
								pendingSsrStateBytes = null;
								return;
							}
							if (pendingSsrStateBytes && !state) {
								try {
									state = decodeStateHydratePayload(pendingSsrStateBytes);
								} catch (err) {
									this.rejectedReadyReason = `state: ${(err as Error).message}`;
									pendingSsrState = null;
									pendingSsrStateBytes = null;
									return;
								}
							}
							this.acceptedReadyMeta = verdict.meta;
							this.rejectedReadyReason = null;
						}
						let snapPayload = snap.payload;
						if (!snapPayload) {
							try {
								snapPayload = decodeDomSnapshotPayload(snap.entry.payload);
							} catch (err) {
								this.rejectedReadyReason = `snapshot: ${(err as Error).message}`;
								pendingSsrState = null;
								pendingSsrStateBytes = null;
								return;
							}
						}
						if (isHedgeWinner()) return;
						htmlLoaded = true;
						claimBundleWin();
						const finalUrl = snapPayload.finalUrl || snap.entry.finalUrl || url;
						bundleTopUrl = finalUrl;
						const entryCookies = extractSetCookies(snap.entry.headers);
						const stateCookies = state?.cookies;
						let setCookies: string[];
						if (stateCookies && stateCookies.length > 0) {
							if (entryCookies.length > 0) {
								setCookies = entryCookies.slice();
								for (let i = 0; i < stateCookies.length; i++)
									setCookies.push(stateCookies[i]);
							} else {
								setCookies = stateCookies;
							}
						} else {
							setCookies = entryCookies;
						}
						if (setCookies.length > 0 && this.onSetCookies) {
							await this.onSetCookies(finalUrl, setCookies, {
								isTopLevel: true,
								topUrl: finalUrl,
							});
						}
						if (this.getDocumentCookies) {
							this.currentCookies = await this.getDocumentCookies(finalUrl);
						} else if (setCookies.length > 0) {
							const visible = extractVisibleCookiePairs(setCookies);
							if (visible.length > 0) {
								this.currentCookies = mergeCookiePairs(
									this.currentCookies,
									visible,
								);
							}
						}
						if (
							this.disposed ||
							myNavGen !== this.navGeneration ||
							navSignal.aborted
						) {
							return;
						}
						if (
							finalUrl !== url &&
							this.historyIndex >= 0 &&
							this.historyEntries[this.historyIndex] === url
						) {
							this.historyEntries[this.historyIndex] = finalUrl;
						}
						if (
							this.disposed ||
							myNavGen !== this.navGeneration ||
							navSignal.aborted ||
							isHedgeWinner()
						) {
							return;
						}
						for (const buffered of preHtmlEntries) {
							await applySubresourceCookies(buffered);
						}
						if (
							this.disposed ||
							myNavGen !== this.navGeneration ||
							navSignal.aborted ||
							isHedgeWinner()
						) {
							return;
						}
						const preparedSnapHtml = await this.applyAdblockForHtml(
							snapPayload.html,
							finalUrl,
							myNavGen,
							navSignal,
						);
						if (
							this.disposed ||
							myNavGen !== this.navGeneration ||
							navSignal.aborted ||
							isHedgeWinner()
						) {
							return;
						}
						this.loadHTMLInternal(
							preparedSnapHtml,
							finalUrl,
							'none',
							state ?? undefined,
							{ preserveWsHandoffs: true, preHtmlEntries },
						);
						if (snapPayload.colorScheme) {
							this.pageColorSchemeValue = snapPayload.colorScheme;
							this.viewport.setPageColorScheme(snapPayload.colorScheme);
						}
						if (
							snapPayload.themeColor &&
							snapPayload.themeColor !== this.themeColorValue
						) {
							this.themeColorValue = snapPayload.themeColor;
							this.onThemeColorChange?.(snapPayload.themeColor);
						}
					};

					if (this.fetchHtml && EDGE_BUNDLE_HTML_HEDGE_MS > 0) {
						hedgeState.timer = setTimeout(() => {
							hedgeState.timer = null;
							startHedgeFetch();
						}, EDGE_BUNDLE_HTML_HEDGE_MS);
						unrefTimerIfPossible(hedgeState.timer);
					}
					await this.edgeBundleClient.fetchBundle(
						{
							url,
							method: 'GET',
							headers: bundleHeaders,
							signal: bundleAbort.signal,
						},
						async (entry) => {
							if (
								this.disposed ||
								myNavGen !== this.navGeneration ||
								navSignal.aborted ||
								isHedgeWinner()
							) {
								return;
							}
							if (entry.entryType === PB_ENTRY_TYPE.READY_STATE) {
								try {
									decodeReadyStatePayload(entry.payload);
									pendingReadyMarker = entry.payload;
								} catch (err) {
									this.rejectedReadyReason = `marker: ${(err as Error).message}`;
								}
								return;
							}
							if (entry.entryType === PB_ENTRY_TYPE.STATE_HYDRATE) {
								pendingSsrStateBytes = entry.payload;
								if (!pendingReadyMarker) {
									try {
										pendingSsrState = decodeStateHydratePayload(entry.payload);
									} catch {
										// Ignore malformed hydration state.
									}
								}
								if (pendingSsrSnapshot && !htmlLoaded) {
									await flushPendingSsrSnapshot();
								}
								return;
							}
							if (
								entry.entryType === PB_ENTRY_TYPE.DOM_SNAPSHOT &&
								!htmlLoaded
							) {
								if (pendingReadyMarker) {
									pendingSsrSnapshot = {
										entry,
										payload: null,
									};
									if (pendingSsrStateBytes !== null) {
										await flushPendingSsrSnapshot();
									}
									return;
								}
								try {
									pendingSsrSnapshot = {
										entry,
										payload: decodeDomSnapshotPayload(entry.payload),
									};
								} catch {
									return;
								}
								if (pendingSsrState) {
									await flushPendingSsrSnapshot();
								}
								return;
							}
							if (entry.entryType === PB_ENTRY_TYPE.MANIFEST) {
								try {
									const urls = decodeManifestPayload(entry.payload);
									for (const u of urls) {
										const norm = normalizeEdgeBundleUrl(u, bundleTopUrl);
										if (norm) this.activeBundleManifest.add(norm);
									}
								} catch {
									// Ignore malformed manifest payload.
								}
								this.activeBundleManifestReceived = true;
								this.flushManifestWaiters();
								return;
							}
							if (entry.entryType === PB_ENTRY_TYPE.WS_HANDOFF) {
								try {
									this.registerWsHandoff(decodeWsHandoffPayload(entry.payload));
								} catch {
									// Ignore malformed WS handoff entry.
								}
								return;
							}
							if (entry.entryType === PB_ENTRY_TYPE.TRAILER) {
								this.activeBundleManifestReceived = true;
								this.flushManifestWaiters();
								if (pendingSsrSnapshot && !htmlLoaded) {
									await flushPendingSsrSnapshot();
								}
								return;
							}
							if (entry.entryType === PB_ENTRY_TYPE.HTML && !htmlLoaded) {
								if (pendingSsrSnapshot) {
									await flushPendingSsrSnapshot();
									// A rejected ready bundle leaves the page unpainted: this
									// HTML entry is the fallback.
									if (htmlLoaded as boolean) return;
								}
								if (isHedgeWinner()) return;
								const isRedirectStatus =
									entry.status === 301 ||
									entry.status === 302 ||
									entry.status === 303 ||
									entry.status === 307 ||
									entry.status === 308;
								let redirectLocation = '';
								if (isRedirectStatus) {
									const eh = entry.headers;
									for (let i = 0; i < eh.length; i++) {
										const h = eh[i];
										const hk = h[0];
										const hv = h[1];
										if (
											hk.length === 8 &&
											(hk === 'location' ||
												hk === 'Location' ||
												((hk.charCodeAt(0) | 32) === 108 &&
													(hk.charCodeAt(1) | 32) === 111 &&
													(hk.charCodeAt(2) | 32) === 99 &&
													(hk.charCodeAt(3) | 32) === 97 &&
													(hk.charCodeAt(4) | 32) === 116 &&
													(hk.charCodeAt(5) | 32) === 105 &&
													(hk.charCodeAt(6) | 32) === 111 &&
													(hk.charCodeAt(7) | 32) === 110)) &&
											hv
										) {
											redirectLocation = hv.trim();
											break;
										}
									}
								}
								if (isRedirectStatus && redirectLocation) {
									const baseForRedirect = entry.finalUrl || url;
									let resolvedRedirect = '';
									try {
										const parsedRedirect = new URL(
											redirectLocation,
											baseForRedirect,
										);
										if (
											parsedRedirect.protocol === 'http:' ||
											parsedRedirect.protocol === 'https:'
										) {
											resolvedRedirect = preserveUrlFragment(
												url,
												parsedRedirect.href,
											);
										}
									} catch {
										// Invalid Location header; fall through to rendering body.
									}
									if (resolvedRedirect) {
										if (redirectDepth >= MAX_EDGE_BUNDLE_REDIRECTS) {
											throw new Error('Too many redirects');
										}
										claimBundleWin();
										const hopSetCookies = extractSetCookies(entry.headers);
										if (hopSetCookies.length > 0 && this.onSetCookies) {
											await this.onSetCookies(baseForRedirect, hopSetCookies, {
												isTopLevel: true,
												topUrl: baseForRedirect,
											});
										}
										if (
											this.disposed ||
											myNavGen !== this.navGeneration ||
											navSignal.aborted
										) {
											return;
										}
										bundleRedirectUrl = resolvedRedirect;
										if (!bundleAbort.signal.aborted) {
											try {
												bundleAbort.abort();
											} catch {
												// Ignore abort listener errors.
											}
										}
										return;
									}
								}
								htmlLoaded = true;
								claimBundleWin();
								const html = edgeTextDecoder.decode(entry.payload);
								const finalUrl = entry.finalUrl || url;
								bundleTopUrl = finalUrl;
								const setCookies = extractSetCookies(entry.headers);
								if (setCookies.length > 0 && this.onSetCookies) {
									await this.onSetCookies(finalUrl, setCookies, {
										isTopLevel: true,
										topUrl: finalUrl,
									});
								}
								if (this.getDocumentCookies) {
									this.currentCookies = await this.getDocumentCookies(finalUrl);
								} else if (setCookies.length > 0) {
									const visible = extractVisibleCookiePairs(setCookies);
									if (visible.length > 0) {
										this.currentCookies = mergeCookiePairs(
											this.currentCookies,
											visible,
										);
									}
								}
								if (
									this.disposed ||
									myNavGen !== this.navGeneration ||
									navSignal.aborted
								) {
									return;
								}
								if (
									finalUrl !== url &&
									this.historyIndex >= 0 &&
									this.historyEntries[this.historyIndex] === url
								) {
									this.historyEntries[this.historyIndex] = finalUrl;
								}
								if (
									this.disposed ||
									myNavGen !== this.navGeneration ||
									navSignal.aborted ||
									isHedgeWinner()
								) {
									return;
								}
								for (const buffered of preHtmlEntries) {
									await applySubresourceCookies(buffered);
								}
								if (
									this.disposed ||
									myNavGen !== this.navGeneration ||
									navSignal.aborted ||
									isHedgeWinner()
								) {
									return;
								}
								const preparedBundleHtml = await this.applyAdblockForHtml(
									html,
									finalUrl,
									myNavGen,
									navSignal,
								);
								if (
									this.disposed ||
									myNavGen !== this.navGeneration ||
									navSignal.aborted ||
									isHedgeWinner()
								) {
									return;
								}
								this.loadHTMLInternal(
									preparedBundleHtml,
									finalUrl,
									'none',
									undefined,
									{
										preserveWsHandoffs: true,
										preHtmlEntries,
									},
								);
								return;
							}
							if (
								entry.entryType === PB_ENTRY_TYPE.CSS ||
								entry.entryType === PB_ENTRY_TYPE.JS ||
								entry.entryType === PB_ENTRY_TYPE.FONT ||
								entry.entryType === PB_ENTRY_TYPE.ICON
							) {
								if (!htmlLoaded) {
									preHtmlEntries.push(entry);
								} else {
									this.hydrateEdgeBundleEntry(entry);
									await applySubresourceCookies(entry);
								}
							}
						},
					);
					if (pendingSsrSnapshot && !htmlLoaded) {
						await flushPendingSsrSnapshot();
					}
					clearHedgeTimer();
					if (
						this.disposed ||
						myNavGen !== this.navGeneration ||
						navSignal.aborted
					) {
						return;
					}
					if (htmlLoaded || isHedgeWinner()) {
						return;
					}
					if (hedgeState.promise) {
						await hedgeState.promise;
						if (
							this.disposed ||
							myNavGen !== this.navGeneration ||
							navSignal.aborted ||
							htmlLoaded ||
							isHedgeWinner()
						) {
							return;
						}
						if (hedgeState.failed) {
							throw hedgeState.error;
						}
					}
				} catch (bundleErr) {
					clearHedgeTimer();
					if (
						this.disposed ||
						myNavGen !== this.navGeneration ||
						navSignal.aborted
					) {
						return;
					}
					if (bundleRedirectUrl) {
						// Expected abort triggered after capturing a 3xx redirect Location.
					} else if (htmlLoaded || isHedgeWinner()) {
						return;
					} else {
						if (hedgeState.promise) {
							await hedgeState.promise;
							if (
								this.disposed ||
								myNavGen !== this.navGeneration ||
								navSignal.aborted ||
								htmlLoaded ||
								isHedgeWinner()
							) {
								return;
							}
							if (hedgeState.failed) {
								throw hedgeState.error;
							}
						}
						if (
							!this.fetchHtml ||
							(bundleErr instanceof Error &&
								bundleErr.message === 'Too many redirects')
						) {
							throw bundleErr;
						}
						// Transparent fallback to standard fetchHtml on 404/error.
					}
				} finally {
					clearHedgeTimer();
					navSignal.removeEventListener('abort', onNavAbortForHedge);
					if (this.activeEdgeBundleNavGen === myNavGen) {
						this.activeEdgeBundleNavGen = -1;
						this.activeBundleManifestReceived = true;
						this.flushManifestWaiters();
						this.flushEdgeBundleWaiters();
					}
				}
				if (bundleRedirectUrl) {
					pendingRedirectUrl = bundleRedirectUrl;
				}
			}
			if (!pendingRedirectUrl) {
				if (!this.fetchHtml) {
					throw new Error(
						'ShadowFrame.navigate() requires a fetchHtml loader option',
					);
				}
				const raw = await this.fetchHtml(url, fetchInit);
				if (
					this.disposed ||
					myNavGen !== this.navGeneration ||
					navSignal.aborted
				)
					return;
				const html = typeof raw === 'string' ? raw : String(raw?.html ?? '');
				const finalUrl =
					typeof raw === 'object' &&
					raw &&
					typeof raw.url === 'string' &&
					raw.url
						? raw.url
						: url;
				if (typeof raw === 'object' && raw && typeof raw.cookies === 'string') {
					this.currentCookies = raw.cookies;
				}
				if (
					finalUrl !== url &&
					this.historyIndex >= 0 &&
					this.historyEntries[this.historyIndex] === url
				) {
					this.historyEntries[this.historyIndex] = finalUrl;
				}
				const preparedHtml = await this.applyAdblockForHtml(
					html,
					finalUrl,
					myNavGen,
					navSignal,
				);
				if (
					this.disposed ||
					myNavGen !== this.navGeneration ||
					navSignal.aborted
				) {
					return;
				}
				this.loadHTMLInternal(preparedHtml, finalUrl, 'none');
			}
		} catch (err) {
			if (this.disposed || myNavGen !== this.navGeneration || navSignal.aborted)
				return;
			this.viewport.setRenderBlocked(false);
			const errMsg =
				err instanceof Error ? err.message : String(err ?? 'Load failed');
			try {
				this.loadHTMLInternal(
					buildShadowNavigationErrorHtml(url, errMsg),
					url,
					'none',
				);
			} catch {
				// Ignore secondary errors while rendering the fallback error page.
			}
			this.setLoading(false);
			throw err;
		}
		if (pendingRedirectUrl) {
			await this.navigateInternal(
				pendingRedirectUrl,
				init,
				'replace',
				redirectDepth + 1,
			);
		}
	}

	/** Fetches HTML via `fetchHtml` and renders it inside the closed ShadowRoot. */
	async navigate(url: string, init?: ShadowNavigateInit): Promise<void> {
		this.migrationBounceCount = 0;
		await this.navigateInternal(url, init, 'push');
	}

	/** Alias for `navigate(url)` matching `Frame.go()`. */
	async go(url: string, init?: ShadowNavigateInit): Promise<void> {
		await this.navigate(url, init);
	}

	/** Navigates backward in this ShadowFrame's history stack. */
	async back(): Promise<void> {
		if (this.disposed || !this.canGoBack) return;
		this.historyIndex -= 1;
		const targetUrl = this.historyEntries[this.historyIndex];
		await this.navigateInternal(targetUrl, undefined, 'none');
	}

	/** Navigates forward in this ShadowFrame's history stack. */
	async forward(): Promise<void> {
		if (this.disposed || !this.canGoForward) return;
		this.historyIndex += 1;
		const targetUrl = this.historyEntries[this.historyIndex];
		await this.navigateInternal(targetUrl, undefined, 'none');
	}

	/** Reloads the current URL in this ShadowFrame. */
	async reload(): Promise<void> {
		if (this.disposed) return;
		const targetUrl =
			this.historyIndex >= 0
				? this.historyEntries[this.historyIndex]
				: this.urlValue;
		if (!targetUrl || targetUrl === 'about:blank') return;
		await this.navigateInternal(targetUrl, undefined, 'none');
	}

	/** Evaluates JavaScript inside the worker's isolated StompRealm. */
	eval<T = unknown>(code: string, timeoutMs = 15000): Promise<T> {
		if (this.disposed) {
			return Promise.reject(new Error('ShadowFrame is disposed'));
		}
		const seq = this.nextSeq();
		return new Promise<T>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | null = null;
			const clearTimer = () => {
				if (timer !== null) {
					clearTimeout(timer);
					timer = null;
				}
			};
			if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
				timer = setTimeout(() => {
					if (!this.pendingEvals.has(seq)) return;
					this.pendingEvals.delete(seq);
					reject(new Error(`ShadowFrame.eval timed out after ${timeoutMs} ms`));
				}, timeoutMs);
			}
			this.pendingEvals.set(seq, {
				resolve: (v: unknown) => {
					clearTimer();
					resolve(v as T);
				},
				reject: (err: Error) => {
					clearTimer();
					reject(err);
				},
			});
			this.sendToWorker(WIRE_OP.EVAL, { id: seq, code }, undefined, seq);
		});
	}

	/** Sends a binary wire `POST_MESSAGE` frame into this ShadowFrame's worker. */
	postMessage(data: unknown, targetOrigin = '*'): void {
		if (this.disposed) return;
		this.sendToWorker(WIRE_OP.POST_MESSAGE, {
			data,
			targetOrigin,
			sourceOrigin: this.originValue,
			sourceFrameId: 'host',
		});
	}

	/** Connects this popup ShadowFrame to its opener ShadowFrame for bidirectional OAuth/postMessage/close. */
	attachOpener(
		opener: ShadowFrame,
		popupId: string,
		hooks?: ShadowOpenerHooks,
	): void {
		if (this.disposed || !opener || !popupId) return;
		this.openerLink = { opener, popupId, hooks };
		opener.registerOpenedPopup(popupId, this);
		this.sendToWorker(WIRE_OP.CUSTOM, {
			kind: 'SET_OPENER',
			type: 'SET_OPENER',
			tabId: this.tabId,
			hasOpener: true,
		});
	}

	/** @internal */
	registerOpenedPopup(popupId: string, popup: ShadowFrame): void {
		if (this.disposed) return;
		this.openedPopups.set(popupId, popup);
	}

	/** @internal */
	receivePopupPostMessage(
		popupId: string,
		data: unknown,
		sourceOrigin: string,
		targetOrigin: string,
	): void {
		if (this.disposed) return;
		this.sendToWorker(WIRE_OP.CUSTOM, {
			kind: 'OPENER_POST_MESSAGE',
			type: 'OPENER_POST_MESSAGE',
			tabId: this.tabId,
			popupId,
			data,
			sourceOrigin,
			targetOrigin,
		});
	}

	/** @internal */
	receiveOpenerPostMessage(
		data: unknown,
		sourceOrigin: string,
		targetOrigin: string,
	): void {
		if (this.disposed) return;
		this.sendToWorker(WIRE_OP.CUSTOM, {
			kind: 'POPUP_POST_MESSAGE',
			type: 'POPUP_POST_MESSAGE',
			tabId: this.tabId,
			data,
			sourceOrigin,
			targetOrigin,
		});
	}

	/** @internal */
	notifyPopupClosed(popupId: string): void {
		this.openedPopups.delete(popupId);
		if (this.disposed) return;
		this.sendToWorker(WIRE_OP.CUSTOM, {
			kind: 'POPUP_CLOSE',
			type: 'POPUP_CLOSE',
			tabId: this.tabId,
			popupId,
		});
	}

	/** @internal */
	notifyPopupNavigated(popupId: string, url: string): void {
		if (this.disposed) return;
		this.sendToWorker(WIRE_OP.CUSTOM, {
			kind: 'POPUP_NAVIGATE',
			type: 'POPUP_NAVIGATE',
			tabId: this.tabId,
			popupId,
			url,
		});
	}

	/** @internal */
	closeFromOpener(): void {
		if (this.disposed) return;
		const hooks = this.openerLink?.hooks;
		this.openerLink = null;
		if (hooks?.onClose) {
			hooks.onClose();
		} else {
			this.dispose();
		}
	}

	/** @internal */
	focusFromOpener(): void {
		if (this.disposed) return;
		this.openerLink?.hooks?.onFocus?.();
	}

	/** @internal */
	navigateFromOpener(url: string): void {
		if (this.disposed || !url) return;
		if (this.openerLink?.hooks?.onNavigate) {
			this.openerLink.hooks.onNavigate(url);
		} else if (this.fetchHtml) {
			void this.navigate(url).catch(() => {});
		}
	}

	/** Marker of the last accepted ready-state bundle (`ENTRY_READY_STATE = 13`), or null. */
	getReadyStateMeta(): ReadyStatePayload | null {
		return this.acceptedReadyMeta;
	}

	/** Reason the last ready-state bundle was dropped for the plain HTML entry, or null. */
	getReadyStateRejection(): string | null {
		return this.rejectedReadyReason;
	}

	/** Register a server-handshaken WebSocket handoff entry (from `ENTRY_WS_HANDOFF = 12`). */
	registerWsHandoff(payload: WsHandoffPayload): void {
		const norm = normalizeWsHandoffUrl(payload.url);
		if (!norm) return;
		if (this.pendingWsHandoffs.size >= 32) {
			let drop = 4;
			for (const oldest of this.pendingWsHandoffs.keys()) {
				this.pendingWsHandoffs.delete(oldest);
				if (--drop === 0) break;
			}
		}
		this.pendingWsHandoffs.set(norm, {
			payload,
			expiresAt: Date.now() + payload.ttlMs,
		});
	}

	/** Atomically consume an unexpired WebSocket handoff matching `url`. */
	consumeWsHandoff(url: string, now = Date.now()): WsHandoffPayload | null {
		const norm = normalizeWsHandoffUrl(url);
		if (!norm) return null;
		const rec = this.pendingWsHandoffs.get(norm);
		if (!rec) return null;
		this.pendingWsHandoffs.delete(norm);
		if (now >= rec.expiresAt) return null;
		return rec.payload;
	}

	/** Enable or disable experimental ready-state resuming (`PB_FLAG.SSR`) without disabling `/_pb` asset bundling. */
	setQuickLoad(enabled: boolean): void {
		this.edgeBundleClient?.setReadyState(Boolean(enabled));
	}

	/** Whether experimental ready-state resuming (`PB_FLAG.SSR`) is enabled on this frame's edge bundle client. */
	isQuickLoadEnabled(): boolean {
		return this.edgeBundleClient?.isReadyStateEnabled() ?? false;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.crashRecoveryTimer !== null) {
			clearTimeout(this.crashRecoveryTimer);
			this.crashRecoveryTimer = null;
		}
		this.stopWorkerHeartbeat();
		this.unregisterSlotDeath?.();
		this.unregisterSlotDeath = null;
		this.visibilityCleanup?.();
		this.visibilityCleanup = null;
		this.mediaEnvCleanup?.();
		this.mediaEnvCleanup = null;
		if (this.openerLink) {
			const link = this.openerLink;
			this.openerLink = null;
			link.opener.notifyPopupClosed(link.popupId);
		}
		this.openedPopups.clear();
		for (const pending of this.pendingEvals.values()) {
			pending.reject(new Error('ShadowFrame disposed'));
		}
		this.pendingEvals.clear();
		for (const ws of this.webSockets.values()) {
			try {
				ws.close(1001, 'dispose');
			} catch {
				// Ignore socket close errors during dispose.
			}
		}
		this.webSockets.clear();
		this.pendingWsHandoffs.clear();
		for (const child of this.children.values()) {
			try {
				child.dispose();
			} catch {
				// Ignore child dispose errors during dispose.
			}
		}
		this.children.clear();
		this.childSenders.clear();
		this.pendingChildren.clear();
		this.deferredBlankChildren.clear();
		this.pendingChildWidgetMessages.clear();
		this.loadedChildNodeIds.clear();
		this.clearCwsFallbackTimers();
		try {
			this.navAbortController?.abort();
		} catch {
			// Ignore abort listener errors during dispose.
		}
		this.navAbortController = null;
		this.abortActiveStreamFetches();
		this.sendToWorker(WIRE_OP.DISPOSE, { tabId: this.tabId });
		if (this.worker && this.workerMessageListener) {
			this.worker.removeEventListener?.('message', this.workerMessageListener);
			this.workerMessageListener = null;
		}
		if (this.worker && this.workerErrorListener) {
			(
				this.worker as PoolWorkerLike & {
					removeEventListener?: (
						type: string,
						fn: (ev: unknown) => void,
					) => void;
				}
			).removeEventListener?.('error', this.workerErrorListener);
			this.workerErrorListener = null;
		}
		this.worker = null;
		if (this.remoteSidecar) {
			try {
				this.remoteSidecar.terminate();
			} catch {
				// Ignore remote sidecar close errors during dispose.
			}
			this.remoteSidecar = null;
		}
		if (this.remoteChildPool) {
			try {
				this.remoteChildPool.dispose();
			} catch {
				// Ignore remote child pool dispose errors during dispose.
			}
			this.remoteChildPool = null;
		}
		if (this.inProcessRuntime) {
			this.inProcessRuntime.dispose();
			this.inProcessRuntime = null;
		}
		this.historyEntries.length = 0;
		this.historyIndex = -1;
		this.onDisposeCb?.();
		try {
			this.handle.dispose();
		} catch {
			// Ignore handle dispose failure during teardown.
		}
		this.clearPreloadedEdgeResources();
		this.activeBundleManifest.clear();
		this.activeBundleManifestReceived = false;
		this.flushManifestWaiters(true);
		this.clearAssetBlobCache();
		try {
			this.viewport.dispose();
		} catch {
			// Ignore viewport dispose failure during teardown.
		}
		if (this.ownsPool) {
			try {
				this.pool.dispose();
			} catch {
				// Ignore pool dispose failure during teardown.
			}
		}
	}

	private dequeueNextAssetTask(): {
		gen: number;
		run: () => void;
		cancel: () => void;
	} | null {
		if (this.highPriorityAssetQueueHead < this.highPriorityAssetQueue.length) {
			const task = this.highPriorityAssetQueue[this.highPriorityAssetQueueHead];
			this.highPriorityAssetQueue[this.highPriorityAssetQueueHead++] =
				undefined;
			if (
				this.highPriorityAssetQueueHead >= this.highPriorityAssetQueue.length
			) {
				this.highPriorityAssetQueue.length = 0;
				this.highPriorityAssetQueueHead = 0;
			}
			if (task) return task;
		}
		if (this.normalAssetQueueHead < this.normalAssetQueue.length) {
			const task = this.normalAssetQueue[this.normalAssetQueueHead];
			this.normalAssetQueue[this.normalAssetQueueHead++] = undefined;
			if (this.normalAssetQueueHead >= this.normalAssetQueue.length) {
				this.normalAssetQueue.length = 0;
				this.normalAssetQueueHead = 0;
			}
			if (task) return task;
		}
		return null;
	}

	private cancelStaleAssetFetches(): void {
		const highQueue = this.highPriorityAssetQueue;
		const highStart = this.highPriorityAssetQueueHead;
		this.highPriorityAssetQueue = [];
		this.highPriorityAssetQueueHead = 0;
		for (let i = highStart; i < highQueue.length; i++) {
			try {
				highQueue[i]?.cancel();
			} catch {
				// Ignore queue cancel errors so remaining asset fetches abort.
			}
		}
		const normalQueue = this.normalAssetQueue;
		const normalStart = this.normalAssetQueueHead;
		this.normalAssetQueue = [];
		this.normalAssetQueueHead = 0;
		for (let i = normalStart; i < normalQueue.length; i++) {
			try {
				normalQueue[i]?.cancel();
			} catch {
				// Ignore queue cancel errors so remaining asset fetches abort.
			}
		}
		for (const controller of this.inflightAssetAbortControllers) {
			try {
				controller.abort();
			} catch {
				// Ignore abort listener errors during navigation/dispose.
			}
		}
		this.inflightAssetAbortControllers.clear();
	}

	private clearAssetBlobCache(): void {
		this.blobCacheGen += 1;
		this.activeAssetFetches = 0;
		this.cancelStaleAssetFetches();
		if (
			typeof URL !== 'undefined' &&
			typeof URL.revokeObjectURL === 'function'
		) {
			for (const blobUrl of this.activeBlobUrls.values()) {
				try {
					URL.revokeObjectURL(blobUrl);
				} catch {
					// Ignore revoke errors during navigation/dispose.
				}
			}
		}
		this.activeBlobUrls.clear();
		this.activeBlobAliases.clear();
		this.pinnedBlobUrls.clear();
		this.assetBlobCache.clear();
		this.inflightBinaryGets.clear();
		this.inflightResourceFetches.clear();
		this.flushEdgeBundleWaiters();
		this.viewport.clearAssetBlobCache(false);
		for (const child of this.children.values()) {
			child.viewport.clearAssetBlobCache(false);
		}
	}

	private incrementActiveAssetFetches(gen: number): void {
		if (gen !== this.blobCacheGen) return;
		this.activeAssetFetches += 1;
	}

	private decrementActiveAssetFetches(gen: number): void {
		if (gen !== this.blobCacheGen) return;
		this.activeAssetFetches = Math.max(0, this.activeAssetFetches - 1);
	}

	private drainAssetFetchQueue(): void {
		const maxConcurrent = resolveMaxConcurrentAssetFetches();
		while (!this.disposed && this.activeAssetFetches < maxConcurrent) {
			const next = this.dequeueNextAssetTask();
			if (!next) break;
			if (next.gen !== this.blobCacheGen) {
				next.cancel();
				continue;
			}
			this.incrementActiveAssetFetches(next.gen);
			next.run();
		}
	}

	/** Alias for `dispose()` matching `Frame.destroy()`. */
	destroy(): void {
		this.dispose();
	}

	private clearPreloadedEdgeResources(): void {
		this.preloadedEdgeResources.clear();
		this.preloadedEdgeRefs.clear();
		this.preloadedEdgeBytes = 0;
	}

	private deletePreloadedEdgeResource(key: string): void {
		const prev = this.preloadedEdgeResources.get(key);
		if (!prev) return;
		this.preloadedEdgeResources.delete(key);
		const refs = (this.preloadedEdgeRefs.get(prev) ?? 1) - 1;
		if (refs <= 0) {
			this.preloadedEdgeRefs.delete(prev);
			this.preloadedEdgeBytes = Math.max(
				0,
				this.preloadedEdgeBytes - (prev.body ? prev.body.byteLength : 0),
			);
		} else {
			this.preloadedEdgeRefs.set(prev, refs);
		}
	}

	private storePreloadedEdgeResource(
		targetHref: string,
		record: PreloadedEdgeResource,
	): void {
		if (!targetHref) return;
		const wakeWaiters = () => {
			const waiters = this.activeEdgeBundleWaiters.get(targetHref);
			if (waiters) {
				this.activeEdgeBundleWaiters.delete(targetHref);
				for (const resolve of waiters) {
					resolve(record);
				}
			}
		};
		const bodyBytes = record.body ? record.body.byteLength : 0;
		if (bodyBytes > MAX_PRELOADED_EDGE_BYTES) {
			wakeWaiters();
			return;
		}
		if (this.preloadedEdgeResources.has(targetHref)) {
			this.deletePreloadedEdgeResource(targetHref);
		}
		const addedBytes = this.preloadedEdgeRefs.has(record) ? 0 : bodyBytes;
		if (
			this.preloadedEdgeResources.size > 0 &&
			(this.preloadedEdgeResources.size >= MAX_PRELOADED_EDGE_RESOURCES ||
				this.preloadedEdgeBytes + addedBytes > MAX_PRELOADED_EDGE_BYTES)
		) {
			const countOverflow =
				this.preloadedEdgeResources.size >= MAX_PRELOADED_EDGE_RESOURCES;
			const targetRemove = countOverflow
				? Math.max(1, MAX_PRELOADED_EDGE_RESOURCES >> 3)
				: 1;
			let removed = 0;
			for (const oldest of this.preloadedEdgeResources.keys()) {
				this.deletePreloadedEdgeResource(oldest);
				removed++;
				if (
					this.preloadedEdgeResources.size === 0 ||
					(this.preloadedEdgeResources.size < MAX_PRELOADED_EDGE_RESOURCES &&
						this.preloadedEdgeBytes + addedBytes <= MAX_PRELOADED_EDGE_BYTES &&
						removed >= targetRemove)
				) {
					break;
				}
			}
		}
		this.preloadedEdgeResources.set(targetHref, record);
		const nextRefs = (this.preloadedEdgeRefs.get(record) ?? 0) + 1;
		this.preloadedEdgeRefs.set(record, nextRefs);
		if (nextRefs === 1) {
			this.preloadedEdgeBytes += bodyBytes;
		}
		wakeWaiters();
	}

	private hydrateEdgeBundleEntry(entry: PageBundleEntry): void {
		if (this.disposed || !entry.finalUrl) return;
		if (entry.status < 200 || entry.status >= 400) return;
		const targetHref = normalizeEdgeBundleUrl(entry.finalUrl, this.urlValue);
		if (!targetHref) return;
		let reqHref = '';
		const eh = entry.headers;
		let cleanHeaders: Array<[string, string]> | null = null;
		for (let i = 0; i < eh.length; i++) {
			const h = eh[i];
			const k = h[0];
			if (
				k.length === 19 &&
				(k === 'x-stomp-request-url' ||
					k.toLowerCase() === 'x-stomp-request-url')
			) {
				if (!cleanHeaders) cleanHeaders = eh.slice(0, i);
				if (h[1] && !reqHref) {
					reqHref = normalizeEdgeBundleUrl(h[1], this.urlValue);
				}
			} else if (cleanHeaders) {
				cleanHeaders.push(h);
			}
		}
		const record: PreloadedEdgeResource = {
			status: entry.status,
			url: targetHref,
			contentType: entry.contentType,
			headers: cleanHeaders ?? eh,
			body: entry.payload,
			entryType: entry.entryType,
		};

		if (
			(entry.entryType === PB_ENTRY_TYPE.FONT ||
				entry.entryType === PB_ENTRY_TYPE.ICON ||
				entry.entryType === PB_ENTRY_TYPE.CSS) &&
			typeof Blob !== 'undefined' &&
			typeof URL !== 'undefined' &&
			typeof URL.createObjectURL === 'function'
		) {
			const aliasHref = reqHref && reqHref !== targetHref ? reqHref : undefined;
			const blobUrl = this.seedEdgeBlobUrl(targetHref, record, aliasHref);
			if (blobUrl) {
				if (
					entry.entryType === PB_ENTRY_TYPE.CSS &&
					entry.payload.byteLength <= MAX_PRELOADED_CSS_TEXT_BYTES
				) {
					record.text = edgeTextDecoder.decode(entry.payload);
				}
				record.blobUrl = blobUrl;
				record.body = null;
			}
		}

		this.storePreloadedEdgeResource(targetHref, record);
		this.flushManifestWaiters(false, targetHref);
		if (reqHref && reqHref !== targetHref) {
			this.storePreloadedEdgeResource(reqHref, record);
			this.flushManifestWaiters(false, reqHref);
		}
	}

	private flushManifestWaiters(cancelAll = false, targetHref?: string): void {
		if (this.activeManifestWaiters.size === 0) return;
		if (targetHref !== undefined && !cancelAll) {
			const set = this.activeManifestWaiters.get(targetHref);
			if (!set || set.size === 0) return;
			const waiters = new Array<(cancel?: boolean) => void>(set.size);
			let idx = 0;
			for (const wake of set) {
				waiters[idx++] = wake;
			}
			for (let i = 0; i < waiters.length; i++) {
				waiters[i](false);
			}
			return;
		}
		const waiters: Array<(cancel?: boolean) => void> = [];
		for (const set of this.activeManifestWaiters.values()) {
			for (const wake of set) {
				waiters.push(wake);
			}
		}
		if (cancelAll) {
			this.activeManifestWaiters.clear();
		}
		for (const wake of waiters) {
			wake(cancelAll);
		}
	}

	private flushEdgeBundleWaiters(): void {
		const sz = this.activeEdgeBundleWaiters.size;
		if (sz === 0) return;
		if (sz === 1) {
			const waiters = this.activeEdgeBundleWaiters.values().next().value!;
			this.activeEdgeBundleWaiters.clear();
			for (let i = 0; i < waiters.length; i++) {
				waiters[i](null);
			}
			return;
		}
		for (const waiters of this.activeEdgeBundleWaiters.values()) {
			for (let i = 0; i < waiters.length; i++) {
				waiters[i](null);
			}
		}
		this.activeEdgeBundleWaiters.clear();
	}

	private getPreloadedEdgeResource(
		rawUrl: string,
	): PreloadedEdgeResource | undefined {
		const targetHref = normalizeEdgeBundleUrl(rawUrl, this.urlValue);
		if (!targetHref) return undefined;
		return this.preloadedEdgeResources.get(targetHref);
	}

	private async waitForEdgeBundleResource(
		rawUrl: string,
	): Promise<PreloadedEdgeResource | null> {
		const targetHref = normalizeEdgeBundleUrl(rawUrl, this.urlValue);
		if (!targetHref) return null;
		const immediate = this.preloadedEdgeResources.get(targetHref);
		if (immediate) return immediate;
		if (this.activeEdgeBundleNavGen !== this.navGeneration) {
			return null;
		}
		if (!this.activeBundleManifest.has(targetHref)) {
			if (this.activeBundleManifestReceived) {
				return null;
			}
			const startedAt = Date.now();
			await new Promise<void>((resolve) => {
				let settled = false;
				const finish = () => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					const set = this.activeManifestWaiters.get(targetHref);
					if (set) {
						set.delete(onManifest);
						if (set.size === 0) {
							this.activeManifestWaiters.delete(targetHref);
						}
					}
					resolve();
				};
				const onManifest = (cancel?: boolean) => {
					if (
						cancel ||
						this.disposed ||
						this.activeBundleManifest.has(targetHref) ||
						this.activeBundleManifestReceived ||
						this.preloadedEdgeResources.has(targetHref) ||
						this.activeEdgeBundleNavGen !== this.navGeneration
					) {
						finish();
					}
				};
				const timer = setTimeout(finish, EDGE_BUNDLE_MANIFEST_WAIT_MS);
				unrefTimerIfPossible(timer);
				let set = this.activeManifestWaiters.get(targetHref);
				if (!set) {
					set = new Set();
					this.activeManifestWaiters.set(targetHref, set);
				}
				set.add(onManifest);
			});
			const afterManifest = this.preloadedEdgeResources.get(targetHref);
			if (afterManifest) return afterManifest;
			if (
				this.disposed ||
				this.activeEdgeBundleNavGen !== this.navGeneration ||
				!this.activeBundleManifest.has(targetHref)
			) {
				return null;
			}
			const remainingMs = Math.max(
				0,
				EDGE_BUNDLE_RESOURCE_WAIT_CAP_MS - (Date.now() - startedAt),
			);
			if (remainingMs <= 0) {
				return this.preloadedEdgeResources.get(targetHref) ?? null;
			}
			return new Promise<PreloadedEdgeResource | null>((resolve) => {
				let settled = false;
				const finish = (entry: PreloadedEdgeResource | null) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					const list = this.activeEdgeBundleWaiters.get(targetHref);
					if (list) {
						const idx = list.indexOf(finish);
						if (idx !== -1) list.splice(idx, 1);
						if (list.length === 0) {
							this.activeEdgeBundleWaiters.delete(targetHref);
						}
					}
					resolve(entry);
				};
				const timer = setTimeout(() => finish(null), remainingMs);
				unrefTimerIfPossible(timer);
				let list = this.activeEdgeBundleWaiters.get(targetHref);
				if (!list) {
					list = [];
					this.activeEdgeBundleWaiters.set(targetHref, list);
				}
				list.push(finish);
			});
		}
		return new Promise<PreloadedEdgeResource | null>((resolve) => {
			let settled = false;
			const finish = (entry: PreloadedEdgeResource | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const list = this.activeEdgeBundleWaiters.get(targetHref);
				if (list) {
					const idx = list.indexOf(finish);
					if (idx !== -1) list.splice(idx, 1);
					if (list.length === 0) {
						this.activeEdgeBundleWaiters.delete(targetHref);
					}
				}
				resolve(entry);
			};
			const timer = setTimeout(
				() => finish(null),
				EDGE_BUNDLE_RESOURCE_WAIT_CAP_MS,
			);
			unrefTimerIfPossible(timer);
			let list = this.activeEdgeBundleWaiters.get(targetHref);
			if (!list) {
				list = [];
				this.activeEdgeBundleWaiters.set(targetHref, list);
			}
			list.push(finish);
		});
	}

	private async lookupEdgeBundleResource(
		rawUrl: string,
	): Promise<PreloadedEdgeResource | null> {
		const immediate = this.getPreloadedEdgeResource(rawUrl);
		if (immediate) return immediate;
		if (this.activeEdgeBundleNavGen !== this.navGeneration) {
			return null;
		}
		return this.waitForEdgeBundleResource(rawUrl);
	}

	private registerBlobAlias(
		targetHref: string,
		aliasHref: string,
		blobUrl: string,
	): void {
		let aliases = this.activeBlobAliases.get(targetHref);
		if (!aliases) {
			aliases = new Set();
			this.activeBlobAliases.set(targetHref, aliases);
		}
		aliases.add(aliasHref);
		this.assetBlobCache.set(aliasHref, Promise.resolve(blobUrl));
		this.viewport.preloadAssetBlobUrl(aliasHref, blobUrl);
	}

	private setActiveBlobUrl(targetHref: string, blobUrl: string): void {
		const prev = this.activeBlobUrls.get(targetHref);
		if (prev && prev !== blobUrl) {
			try {
				URL.revokeObjectURL(prev);
			} catch {
				// Ignore revoke errors when replacing an active blob URL.
			}
		}
		this.activeBlobUrls.set(targetHref, blobUrl);
	}

	private evictActiveBlobUrlsIfNeeded(): void {
		while (this.activeBlobUrls.size > MAX_ACTIVE_BLOB_URLS) {
			let oldestKey: string | undefined;
			let firstKey: string | undefined;
			for (const key of this.activeBlobUrls.keys()) {
				if (firstKey === undefined) firstKey = key;
				if (!this.pinnedBlobUrls.has(key)) {
					oldestKey = key;
					break;
				}
			}
			if (!oldestKey) {
				oldestKey = firstKey;
			}
			if (!oldestKey) break;
			const oldestBlob = this.activeBlobUrls.get(oldestKey);
			this.activeBlobUrls.delete(oldestKey);
			this.pinnedBlobUrls.delete(oldestKey);
			this.assetBlobCache.delete(oldestKey);
			this.viewport.evictAssetBlobUrl(oldestKey);
			const aliases = this.activeBlobAliases.get(oldestKey);
			if (aliases) {
				this.activeBlobAliases.delete(oldestKey);
				for (const alias of aliases) {
					this.assetBlobCache.delete(alias);
					this.viewport.evictAssetBlobUrl(alias);
					const aliasRec = this.preloadedEdgeResources.get(alias);
					if (aliasRec && aliasRec.blobUrl === oldestBlob) {
						aliasRec.blobUrl = undefined;
					}
				}
			}
			const rec = this.preloadedEdgeResources.get(oldestKey);
			if (rec && rec.blobUrl === oldestBlob) {
				rec.blobUrl = undefined;
			}
			if (oldestBlob) {
				try {
					URL.revokeObjectURL(oldestBlob);
				} catch {
					// Ignore revoke errors on eviction.
				}
			}
		}
	}

	private seedEdgeBlobUrl(
		targetHref: string,
		record: PreloadedEdgeResource,
		aliasHref?: string,
	): string | null {
		if (
			this.disposed ||
			typeof Blob === 'undefined' ||
			typeof URL === 'undefined' ||
			typeof URL.createObjectURL !== 'function'
		) {
			return null;
		}
		const existing = this.activeBlobUrls.get(targetHref);
		if (existing) {
			this.assetBlobCache.set(targetHref, Promise.resolve(existing));
			this.viewport.preloadAssetBlobUrl(targetHref, existing);
			if (aliasHref && aliasHref !== targetHref) {
				this.registerBlobAlias(targetHref, aliasHref, existing);
			}
			return existing;
		}
		if (!record.body) {
			if (record.blobUrl && aliasHref && aliasHref !== targetHref) {
				this.registerBlobAlias(targetHref, aliasHref, record.blobUrl);
			}
			return record.blobUrl ?? null;
		}
		try {
			const mime = inferAssetMimeType(targetHref, record.contentType || '');
			const blob = new Blob(
				[record.body as BlobPart],
				mime ? { type: mime } : undefined,
			);
			const blobUrl = URL.createObjectURL(blob);
			this.setActiveBlobUrl(targetHref, blobUrl);
			if (isFontAsset(mime, targetHref)) {
				this.pinnedBlobUrls.add(targetHref);
			}
			this.assetBlobCache.set(targetHref, Promise.resolve(blobUrl));
			if (aliasHref && aliasHref !== targetHref) {
				this.registerBlobAlias(targetHref, aliasHref, blobUrl);
			}
			this.evictActiveBlobUrlsIfNeeded();
			this.viewport.preloadAssetBlobUrl(targetHref, blobUrl);
			return blobUrl;
		} catch {
			return null;
		}
	}

	private async readPreloadedEdgeBody(
		record: PreloadedEdgeResource,
	): Promise<Uint8Array | null> {
		if (record.body) return record.body;
		if (!record.blobUrl || typeof fetch !== 'function') return null;
		if (record.pendingBodyRead) return record.pendingBodyRead;
		const blobUrl = record.blobUrl;
		const promise: Promise<Uint8Array | null> = (async () => {
			try {
				const res = await fetch(blobUrl);
				if (!res.ok) return null;
				return new Uint8Array(await res.arrayBuffer());
			} catch {
				return null;
			}
		})();
		record.pendingBodyRead = promise;
		const clearPending = () => {
			if (record.pendingBodyRead === promise) {
				record.pendingBodyRead = undefined;
			}
		};
		promise.then(clearPending, clearPending);
		return promise;
	}

	private loadAssetBlobUrl(
		absUrl: string,
		explicitHighPriority = false,
	): Promise<string | null> {
		if (
			this.disposed ||
			typeof Blob === 'undefined' ||
			typeof URL === 'undefined' ||
			typeof URL.createObjectURL !== 'function'
		) {
			return Promise.resolve(null);
		}
		let parsed: URL;
		try {
			parsed = new URL(absUrl, this.urlValue);
		} catch {
			return Promise.resolve(null);
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return Promise.resolve(null);
		}
		const targetHref = normalizeEdgeBundleUrl(parsed.href);
		const existing = this.assetBlobCache.get(targetHref);
		if (existing) return existing;
		const preloaded = this.getPreloadedEdgeResource(targetHref);
		if (preloaded) {
			const seeded = this.seedEdgeBlobUrl(targetHref, preloaded);
			if (seeded) return Promise.resolve(seeded);
		}
		const canWaitForBundle =
			this.edgeBundleClient !== null &&
			this.activeEdgeBundleNavGen === this.navGeneration;
		if (!this.fetchBinaryResource && !canWaitForBundle) {
			return Promise.resolve(null);
		}
		const gen = this.blobCacheGen;
		const evictIfCurrent = () => {
			if (this.assetBlobCache.get(targetHref) === pending) {
				this.assetBlobCache.delete(targetHref);
			}
		};
		const fetcher = this.fetchBinaryResource;
		const highPriority =
			explicitHighPriority || HIGH_PRIORITY_ASSET_RE.test(targetHref);
		const pending = new Promise<string | null>((resolve) => {
			let settled = false;
			const finish = (val: string | null): void => {
				if (settled) return;
				settled = true;
				resolve(val);
			};
			const startNetworkFetch = () => {
				if (!fetcher) {
					evictIfCurrent();
					finish(null);
					return;
				}
				const task = {
					gen,
					cancel: () => {
						evictIfCurrent();
						finish(null);
					},
					run: () => {
						let slotReleased = false;
						const releaseSlot = () => {
							if (slotReleased) return;
							slotReleased = true;
							this.decrementActiveAssetFetches(gen);
							this.drainAssetFetchQueue();
						};
						if (this.disposed || gen !== this.blobCacheGen) {
							evictIfCurrent();
							finish(null);
							releaseSlot();
							return;
						}
						const linked = createLinkedAbortTimeout(
							this.navAbortController?.signal,
							ASSET_FETCH_TIMEOUT_MS,
						);
						this.inflightAssetAbortControllers.add(linked.controller);
						let binPromise = this.inflightBinaryGets.get(targetHref);
						if (!binPromise) {
							const isImageAsset = IMAGE_ASSET_DEST_RE.test(targetHref);
							const started = fetcher(
								targetHref,
								(isImageAsset
									? {
											signal: linked.controller.signal,
											dest: 'image',
											mode: 'no-cors',
										}
									: {
											signal: linked.controller.signal,
										}) as Parameters<WorkerBinaryFetchFn>[1],
							);
							const cleanupInflight = (): void => {
								if (this.inflightBinaryGets.get(targetHref) === started) {
									this.inflightBinaryGets.delete(targetHref);
								}
							};
							started.then(cleanupInflight, cleanupInflight);
							this.inflightBinaryGets.set(targetHref, started);
							binPromise = started;
						}
						raceWithAbort(binPromise, linked.controller.signal, () =>
							linked.timedOut()
								? 'Asset fetch timed out'
								: 'Navigation cancelled asset fetch',
						)
							.then((res) => {
								if (
									this.disposed ||
									gen !== this.blobCacheGen ||
									res.status < 200 ||
									res.status >= 400
								) {
									evictIfCurrent();
									finish(null);
									return;
								}
								const existingBlobUrl = this.activeBlobUrls.get(targetHref);
								if (existingBlobUrl) {
									finish(existingBlobUrl);
									return;
								}
								let rawContentType = '';
								const resHeaders = res.headers;
								if (resHeaders) {
									for (const k in resHeaders) {
										if (
											Object.prototype.hasOwnProperty.call(resHeaders, k) &&
											k.length === 12 &&
											(k === 'content-type' ||
												k.toLowerCase() === 'content-type')
										) {
											rawContentType = resHeaders[k];
											break;
										}
									}
								}
								const contentType = inferAssetMimeType(
									targetHref,
									rawContentType,
								);
								const blobUrl = URL.createObjectURL(
									new Blob(
										[res.body as BlobPart],
										contentType ? { type: contentType } : undefined,
									),
								);
								this.setActiveBlobUrl(targetHref, blobUrl);
								if (isFontAsset(contentType, targetHref)) {
									this.pinnedBlobUrls.add(targetHref);
								}
								this.evictActiveBlobUrlsIfNeeded();
								finish(blobUrl);
							})
							.catch(() => {
								evictIfCurrent();
								finish(null);
							})
							.finally(() => {
								this.inflightAssetAbortControllers.delete(linked.controller);
								linked.cleanup();
								releaseSlot();
							});
					},
				};
				if (highPriority) {
					this.highPriorityAssetQueue.push(task);
				} else {
					this.normalAssetQueue.push(task);
				}
				this.drainAssetFetchQueue();
			};
			if (canWaitForBundle) {
				void this.lookupEdgeBundleResource(targetHref).then((hit) => {
					if (this.disposed || gen !== this.blobCacheGen) {
						evictIfCurrent();
						finish(null);
						return;
					}
					if (hit) {
						const seeded = this.seedEdgeBlobUrl(targetHref, hit);
						if (seeded) {
							finish(seeded);
							return;
						}
					}
					startNetworkFetch();
				});
			} else {
				startNetworkFetch();
			}
		});
		this.assetBlobCache.set(targetHref, pending);
		return pending;
	}

	private resolveResourceLoader(): VdomResourceLoader | undefined {
		const baseLoader: VdomResourceLoader | undefined = this.fetchResource
			? this.fetchResource
			: this.fetchHtml
				? async (url: string) => {
						const raw = await this.fetchHtml!(url);
						return typeof raw === 'string' ? raw : String(raw?.html ?? '');
					}
				: undefined;
		if (!this.edgeBundleClient) return baseLoader;
		return async (url: string, init) => {
			const method = upperMethod(init?.method);
			if (method === 'GET' && init?.body === undefined) {
				const hit = await this.lookupEdgeBundleResource(url);
				if (hit) {
					if (hit.text !== undefined) {
						return hit.text;
					}
					const bytes = await this.readPreloadedEdgeBody(hit);
					if (bytes) {
						const decoded = edgeTextDecoder.decode(bytes);
						if (bytes.byteLength <= MAX_PRELOADED_CSS_TEXT_BYTES) {
							hit.text = decoded;
						}
						return decoded;
					}
				}
			}
			if (!baseLoader) {
				throw new Error('No fetchResource loader configured');
			}
			return baseLoader(url, init);
		};
	}

	#hasCustomCoalesceHeader(
		headers: Record<string, string> | undefined,
	): boolean {
		if (headers === undefined) return false;
		for (const k in headers) {
			if (!Object.prototype.hasOwnProperty.call(headers, k)) continue;
			const len = k.length;
			if (len === 6) {
				if (eqAsciiLower(k, 'accept')) continue;
			} else if (len === 7) {
				if (eqAsciiLower(k, 'referer')) continue;
			} else if (len === 15) {
				if (eqAsciiLower(k, 'accept-language')) continue;
			}
			return true;
		}
		return false;
	}

	private enqueueBinaryFetch(
		url: string,
		init?: Parameters<WorkerBinaryFetchFn>[1],
	): Promise<WorkerBinaryFetchResult> {
		const fetcher = this.fetchBinaryResource!;
		const method = upperMethod(init?.method);
		if (method !== 'GET' && method !== 'HEAD') {
			return fetcher(url, init);
		}
		const hasCustomHeader = this.#hasCustomCoalesceHeader(init?.headers);
		const canCoalesce =
			method === 'GET' && init?.body === undefined && !hasCustomHeader;
		if (canCoalesce) {
			const existing = this.inflightBinaryGets.get(url);
			if (existing) return existing;
		}
		const gen = this.blobCacheGen;
		const highPriority = HIGH_PRIORITY_ASSET_RE.test(url);
		const pending = new Promise<WorkerBinaryFetchResult>((resolve, reject) => {
			let settled = false;
			const task = {
				gen,
				cancel: () => {
					if (settled) return;
					settled = true;
					reject(new Error('Navigation cancelled binary asset fetch'));
				},
				run: () => {
					let slotReleased = false;
					const releaseSlot = () => {
						if (slotReleased) return;
						slotReleased = true;
						this.decrementActiveAssetFetches(gen);
						this.drainAssetFetchQueue();
					};
					if (this.disposed || gen !== this.blobCacheGen) {
						if (!settled) {
							settled = true;
							reject(new Error('Navigation cancelled binary asset fetch'));
						}
						releaseSlot();
						return;
					}
					const linked = createLinkedAbortTimeout(
						init?.signal ?? this.navAbortController?.signal,
						ASSET_FETCH_TIMEOUT_MS,
					);
					this.inflightAssetAbortControllers.add(linked.controller);
					const nextInit = {
						...init,
						signal: linked.controller.signal,
					} as Parameters<WorkerBinaryFetchFn>[1];
					raceWithAbort(fetcher(url, nextInit), linked.controller.signal, () =>
						linked.timedOut()
							? 'Binary asset fetch timed out'
							: 'Navigation cancelled binary asset fetch',
					)
						.then(
							(res) => {
								if (!settled) {
									settled = true;
									resolve(res);
								}
							},
							(err) => {
								if (!settled) {
									settled = true;
									reject(err);
								}
							},
						)
						.finally(() => {
							this.inflightAssetAbortControllers.delete(linked.controller);
							linked.cleanup();
							releaseSlot();
						});
				},
			};
			if (highPriority) {
				this.highPriorityAssetQueue.push(task);
			} else {
				this.normalAssetQueue.push(task);
			}
			this.drainAssetFetchQueue();
		});
		if (canCoalesce) {
			const tracked = pending.finally(() => {
				if (this.inflightBinaryGets.get(url) === tracked) {
					this.inflightBinaryGets.delete(url);
				}
			});
			this.inflightBinaryGets.set(url, tracked);
			return tracked;
		}
		return pending;
	}

	private resolveBinaryResourceLoader(
		allowNativeFetch = false,
		checkPreloaded = true,
	): WorkerBinaryFetchFn | undefined {
		const wrapPreloaded = (
			baseFn: WorkerBinaryFetchFn,
		): WorkerBinaryFetchFn => {
			if (!this.edgeBundleClient || !checkPreloaded) return baseFn;
			return async (url, init) => {
				const method = upperMethod(init?.method);
				if (method === 'GET' && init?.body === undefined) {
					const hit = await this.lookupEdgeBundleResource(url);
					if (hit) {
						const bytes = await this.readPreloadedEdgeBody(hit);
						if (bytes) {
							const headers: Record<string, string> = Object.create(null);
							const hh = hit.headers;
							for (let i = 0; i < hh.length; i++) {
								const h = hh[i];
								headers[h[0].toLowerCase()] = h[1];
							}
							if (hit.contentType && !headers['content-type']) {
								headers['content-type'] = hit.contentType;
							}
							return {
								status: hit.status,
								statusText: 'OK',
								url: hit.url,
								headers,
								body: bytes,
							};
						}
					}
				}
				return baseFn(url, init);
			};
		};
		if (this.fetchBinaryResource) {
			return wrapPreloaded((url, init) => this.enqueueBinaryFetch(url, init));
		}
		const textLoader = this.resolveResourceLoader();
		if (textLoader) {
			return async (url, init) => {
				const text = await textLoader(url, {
					kind: 'fetch',
					method: init?.method,
					headers: init?.headers,
					body: typeof init?.body === 'string' ? init.body : undefined,
				});
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: {},
					body:
						text === null || text === undefined || text === ''
							? EMPTY_BYTES
							: encodeDialogAsciiOrUtf8(
									typeof text === 'string' ? text : String(text),
								),
				};
			};
		}
		if (allowNativeFetch && typeof globalThis.fetch === 'function') {
			return async (url, init): Promise<WorkerBinaryFetchResult> => {
				let ws = 0;
				while (ws < url.length && url.charCodeAt(ws) <= 32) ws++;
				if (
					(url.length - ws >= 5 &&
						(url.charCodeAt(ws) | 32) === 102 &&
						(url.charCodeAt(ws + 1) | 32) === 105 &&
						(url.charCodeAt(ws + 2) | 32) === 108 &&
						(url.charCodeAt(ws + 3) | 32) === 101 &&
						url.charCodeAt(ws + 4) === 58) ||
					(ws < url.length &&
						url.charCodeAt(ws) > 127 &&
						url.trim().toLowerCase().startsWith('file:'))
				) {
					throw new TypeError(`Refused to fetch blocked URL: ${url}`);
				}
				const method = upperMethod(init?.method);
				let body: BodyInit | undefined;
				const rawBody = init?.body;
				if (rawBody !== undefined && method !== 'GET' && method !== 'HEAD') {
					if (typeof rawBody === 'string') {
						body = rawBody;
					} else if (rawBody instanceof Uint8Array) {
						if (rawBody.buffer instanceof ArrayBuffer) {
							body = rawBody as Uint8Array<ArrayBuffer>;
						} else {
							const copy = new Uint8Array(rawBody.byteLength);
							copy.set(rawBody);
							body = copy;
						}
					}
				}
				const res = await globalThis.fetch(url, {
					method,
					headers: init?.headers,
					body,
				});
				const buf = await res.arrayBuffer();
				const headers: Record<string, string> = Object.create(null);
				res.headers.forEach((v, k) => {
					headers[k] = v;
				});
				return {
					status: res.status,
					statusText: res.statusText,
					url: res.url || url,
					headers,
					body: new Uint8Array(buf),
				};
			};
		}
		return undefined;
	}

	private nextSeq(): number {
		const seq = this.seqCounter;
		this.seqCounter = (this.seqCounter % 0xffff) + 1;
		return seq;
	}

	private sendToWorker(
		opcode: WireOpcode,
		payload?: unknown,
		ports?: MessagePort[],
		seq?: number,
	): void {
		const hasPorts = Boolean(ports && ports.length > 0);
		const compress = this.worker instanceof RemoteWorkerClient;
		const buf = encodeWireFrame(opcode, payload, {
			seq: seq ?? this.nextSeq(),
			hasPorts,
			compress,
		});
		this.stats.framesSent += 1;
		this.stats.wireBytesSent += buf.byteLength;

		if (this.inProcessRuntime) {
			this.inProcessRuntime.handleMessage(
				buf,
				ports as unknown as readonly VdomPortLike[] | undefined,
			);
			return;
		}
		const transfer: Transferable[] = [buf];
		if (ports) {
			for (let i = 0; i < ports.length; i++) {
				transfer.push(ports[i]);
			}
		}
		if (this.pool.getSlotTabCount(this.tabId) > 1) {
			this.handle.postMessage(
				{ __stompTabId: this.tabId, data: buf },
				transfer,
			);
			return;
		}
		this.handle.postMessage(buf, transfer);
	}

	private sendRawResourceBytesToWorker(
		requestId: number,
		bytes: Uint8Array,
	): boolean {
		if (this.disposed || this.inProcessRuntime) return false;
		if (this.worker instanceof RemoteWorkerClient) {
			this.sendToWorker(WIRE_OP.CUSTOM, {
				type: 'FETCH_RESOURCE_RESULT',
				kind: 'FETCH_RESOURCE_RESULT',
				requestId,
				ok: true,
				bytes,
			});
			return true;
		}
		const ab = bytes.slice().buffer;
		this.stats.framesSent += 1;
		this.stats.wireBytesSent += ab.byteLength;
		const msg = {
			type: 'FETCH_RESOURCE_RESULT',
			kind: 'FETCH_RESOURCE_RESULT',
			requestId,
			ok: true,
			bytes: ab,
		};
		if (this.pool.getSlotTabCount(this.tabId) > 1) {
			this.handle.postMessage({ __stompTabId: this.tabId, data: msg }, [ab]);
		} else {
			this.handle.postMessage(msg, [ab]);
		}
		return true;
	}

	private sendWsEventToWorker(ev: Record<string, unknown>): void {
		if (this.disposed) return;
		if (
			ev.data instanceof ArrayBuffer &&
			!this.inProcessRuntime &&
			!(this.worker instanceof RemoteWorkerClient)
		) {
			const msg = { opcode: WIRE_OP.WS_EVENT, ...ev };
			this.stats.framesSent += 1;
			this.stats.wireBytesSent += ev.data.byteLength;
			if (this.pool.getSlotTabCount(this.tabId) > 1) {
				this.handle.postMessage({ __stompTabId: this.tabId, data: msg }, [
					ev.data,
				]);
			} else {
				this.handle.postMessage(msg, [ev.data]);
			}
			return;
		}
		this.sendToWorker(WIRE_OP.WS_EVENT, ev);
	}

	private isChromeWebStoreUrl(rawUrl: string): boolean {
		if (
			!rawUrl.includes('chromewebstore.google.com') &&
			!rawUrl.includes('chrome.google.com')
		) {
			return false;
		}
		try {
			const parsed = new URL(rawUrl);
			if (parsed.origin === 'https://chromewebstore.google.com') return true;
			if (
				parsed.origin === 'https://chrome.google.com' &&
				parsed.pathname.startsWith('/webstore')
			) {
				return true;
			}
		} catch {
			// Ignore malformed URLs.
		}
		return false;
	}

	private async tryChromeWebStoreButtonFallback(
		nodeId: number,
		prevApiCount: number,
		clickGen: number,
	): Promise<void> {
		if (
			this.disposed ||
			!this.onWebStoreApi ||
			clickGen !== this.navGeneration ||
			this.webStoreActionCount !== prevApiCount ||
			!this.isChromeWebStoreUrl(this.urlValue)
		) {
			return;
		}
		const inspectScript = `(function(nid){
			try {
				var el = typeof document.getNodeById === 'function' ? document.getNodeById(nid) : null;
				if (!el) {
					var all = document.querySelectorAll('*');
					for (var i = 0; i < all.length; i++) {
						if (all[i] && all[i].nodeId === nid) { el = all[i]; break; }
					}
				}
				if (!el) return null;
				var cur = el;
				var btn = null;
				var action = '';
				for (var depth = 0; cur && depth < 8; depth++) {
					var tag = String(cur.tagName || '').toUpperCase();
					var role = typeof cur.getAttribute === 'function' ? String(cur.getAttribute('role') || '').toLowerCase() : '';
					var aria = typeof cur.getAttribute === 'function' ? String(cur.getAttribute('aria-label') || '') : '';
					var txt = String(cur.textContent || '').replace(/\\s+/g, ' ').trim();
					var label = (aria || txt).trim();
					if (/^add\\s+to\\s+chrome$/i.test(label) || /^add\\s+to\\s+chrome$/i.test(txt)) {
						btn = cur;
						action = 'install';
						break;
					}
					if (/^remove\\s+from\\s+chrome$/i.test(label) || /^remove\\s+from\\s+chrome$/i.test(txt)) {
						btn = cur;
						action = 'uninstall';
						break;
					}
					if (tag === 'BUTTON' || role === 'button') {
						if (/add\\s+to\\s+chrome/i.test(txt) || /add\\s+to\\s+chrome/i.test(aria)) {
							btn = cur;
							action = 'install';
							break;
						}
						if (/remove\\s+from\\s+chrome/i.test(txt) || /remove\\s+from\\s+chrome/i.test(aria)) {
							btn = cur;
							action = 'uninstall';
							break;
						}
						break;
					}
					cur = cur.parentElement || cur.parentNode;
				}
				if (!btn || !action) return null;
				var id = '';
				var scan = btn;
				for (var d = 0; scan && d < 10 && !id; d++) {
					if (typeof scan.getAttribute === 'function') {
						var attrs = ['data-item-id', 'data-id', 'data-extension-id', 'href'];
						for (var a = 0; a < attrs.length; a++) {
							var val = String(scan.getAttribute(attrs[a]) || '');
							var m = val.match(/\\b([a-p]{32})\\b/i);
							if (m) { id = m[1].toLowerCase(); break; }
						}
					}
					scan = scan.parentElement || scan.parentNode;
				}
				if (!id) {
					var urlMatch = String(location.href || '').match(/\\/detail\\/(?:[^/?#]+\\/)?([a-p]{32})(?:[/?#]|$)/i)
						|| String(location.href || '').match(/\\b([a-p]{32})\\b/i);
					if (urlMatch) id = urlMatch[1].toLowerCase();
				}
				if (!id) return null;
				var h1 = document.querySelector('h1');
				var rawTitle = (h1 && h1.textContent ? String(h1.textContent).trim() : '')
					|| String(document.title || '').replace(/\\s*[-–|]\\s*Chrome Web Store.*$/i, '').trim()
					|| id;
				var ogImg = document.querySelector('meta[property="og:image"]');
				var iconUrl = (ogImg && typeof ogImg.getAttribute === 'function' ? ogImg.getAttribute('content') : '') || '';
				if (!iconUrl) {
					var img = document.querySelector('img[src*="googleusercontent"]');
					if (img && typeof img.getAttribute === 'function') iconUrl = img.getAttribute('src') || '';
				}
				return JSON.stringify({ action: action, id: id, name: rawTitle, iconUrl: iconUrl, btnNodeId: btn.nodeId || nid });
			} catch (e) { return ''; }
		})(${Number(nodeId)})`;
		let info: {
			action?: string;
			id?: string;
			name?: string;
			iconUrl?: string;
			btnNodeId?: number;
		} | null = null;
		try {
			const rawJson = await this.eval<string>(inspectScript, 2000);
			if (typeof rawJson === 'string' && rawJson.startsWith('{')) {
				info = JSON.parse(rawJson) as {
					action?: string;
					id?: string;
					name?: string;
					iconUrl?: string;
					btnNodeId?: number;
				};
			}
		} catch {
			return;
		}
		if (
			!info ||
			!info.id ||
			this.disposed ||
			clickGen !== this.navGeneration ||
			this.webStoreActionCount !== prevApiCount
		) {
			return;
		}
		this.webStoreActionCount += 1;
		const extId = String(info.id).toLowerCase();
		const extName = String(info.name || extId);
		const updateButtonLabel = (nextLabel: string) => {
			if (this.disposed || clickGen !== this.navGeneration) return;
			const targetNodeId = Number(info?.btnNodeId ?? nodeId);
			void this.eval(
				`(function(nid, lbl){
					try {
						var el = typeof document.getNodeById === 'function' ? document.getNodeById(nid) : null;
						if (!el) return;
						if (typeof el.getAttribute === 'function' && el.getAttribute('aria-label')) {
							el.setAttribute('aria-label', lbl);
						}
						el.textContent = lbl;
					} catch (e) {}
				})(${targetNodeId}, ${JSON.stringify(nextLabel)})`,
				1500,
			).catch(() => {});
		};

		if (info.action === 'install') {
			try {
				const statusRes = await this.onWebStoreApi(
					'webstorePrivate',
					'getExtensionStatus',
					[extId],
				);
				if (statusRes?.value === 'enabled' || statusRes?.value === 'disabled') {
					updateButtonLabel('Remove from Chrome');
					return;
				}
				const manifestJson = JSON.stringify({
					name: extName,
					version: '1.0.0',
					manifest_version: 3,
				});
				const manifestArg: Record<string, unknown> = {
					id: extId,
					manifest: manifestJson,
					localizedName: extName,
				};
				if (info.iconUrl) manifestArg.iconUrl = info.iconUrl;
				const beginRes = await this.onWebStoreApi(
					'webstorePrivate',
					'beginInstallWithManifest3',
					[manifestArg],
				);
				if (beginRes?.error) return;
				const doneRes = await this.onWebStoreApi(
					'webstorePrivate',
					'completeInstall',
					[extId],
				);
				if (!doneRes?.error) {
					updateButtonLabel('Remove from Chrome');
				}
			} catch {
				// Ignore fallback install errors.
			}
		} else if (info.action === 'uninstall') {
			try {
				const removeRes = await this.onWebStoreApi('management', 'uninstall', [
					extId,
					{ showConfirmDialog: true },
				]);
				if (!removeRes?.error) {
					updateButtonLabel('Add to Chrome');
				}
			} catch {
				// Ignore fallback uninstall errors.
			}
		}
	}

	private forwardEventToWorker(event: ForwardedViewportEvent): void {
		if (this.disposed) return;
		const isCwsClick =
			event.type === 'click' &&
			typeof event.nodeId === 'number' &&
			event.nodeId > 0 &&
			Boolean(this.onWebStoreApi) &&
			this.isChromeWebStoreUrl(this.urlValue);
		const prevApiCount = this.webStoreActionCount;
		const clickGen = this.navGeneration;
		this.sendToWorker(WIRE_OP.EVENT, event);
		if (isCwsClick) {
			const timer = setTimeout(() => {
				this.cwsFallbackTimers.delete(timer);
				void this.tryChromeWebStoreButtonFallback(
					event.nodeId!,
					prevApiCount,
					clickGen,
				);
			}, 80);
			this.cwsFallbackTimers.add(timer);
		}
	}

	private handleWorkerInbound(
		rawData: unknown,
		_ports?: readonly MessagePortLike[],
		preDecodedFrame?: WireFrame<Record<string, unknown>>,
	): void {
		if (this.disposed) {
			if (rawData && typeof rawData === 'object' && 'bitmap' in rawData) {
				closeBitmapSafe((rawData as { bitmap?: unknown }).bitmap);
			}
			return;
		}
		if (!isWireFrame(rawData)) {
			if (rawData && typeof rawData === 'object') {
				const rawObj = rawData as Record<string, unknown>;
				if (rawObj.opcode === WIRE_OP.CANVAS_FRAME) {
					if (
						typeof rawObj.tabId === 'string' &&
						rawObj.tabId &&
						rawObj.tabId !== this.tabId
					) {
						closeBitmapSafe(rawObj.bitmap);
						return;
					}
					const nodeId = Number(rawObj.nodeId);
					this.stats.framesReceived += 1;
					if (rawObj.bitmap) {
						if (this.disposed) {
							closeBitmapSafe(rawObj.bitmap);
							return;
						}
						(
							this.viewport as unknown as {
								applyCanvasBitmap?: (
									nodeId: number,
									bitmap: ImageBitmap,
								) => void;
							}
						).applyCanvasBitmap?.(nodeId, rawObj.bitmap as ImageBitmap);
					}
					return;
				}
				if (rawObj.opcode === WIRE_OP.WS_CMD) {
					const wsPayload = rawObj;
					if (
						typeof wsPayload.tabId === 'string' &&
						wsPayload.tabId &&
						wsPayload.tabId !== this.tabId
					) {
						return;
					}
					const rawBin = wsPayload.data;
					const byteLen =
						rawBin instanceof ArrayBuffer
							? rawBin.byteLength
							: ArrayBuffer.isView(rawBin)
								? rawBin.byteLength
								: 0;
					this.stats.framesReceived += 1;
					this.stats.wireBytesReceived += byteLen;
					this.handleWsCommand(wsPayload, this.webSockets, (ev) =>
						this.sendWsEventToWorker(ev),
					);
				}
			}
			return;
		}

		const frame =
			preDecodedFrame ?? decodeWireFrame<Record<string, unknown>>(rawData);
		if (
			frame.payload &&
			typeof frame.payload === 'object' &&
			typeof frame.payload.tabId === 'string' &&
			frame.payload.tabId &&
			frame.payload.tabId !== this.tabId
		) {
			return;
		}
		this.stats.framesReceived += 1;
		this.stats.wireBytesReceived += frame.wireBytes;
		this.lastWorkerActivityAt = Date.now();
		this.lastHeartbeatPingAt = 0;

		switch (frame.opcode) {
			case WIRE_OP.PONG: {
				break;
			}
			case WIRE_OP.MUTATIONS: {
				const bytes = frame.payload as unknown as Uint8Array;
				if (bytes instanceof Uint8Array && bytes.byteLength > 0) {
					this.viewport.enqueueTransferable(bytes);
					const pending = this.pendingChildren;
					const sz = pending.size;
					if (sz > 0) {
						this.viewport.flush();
						if (sz === 1) {
							const entry = pending.entries().next().value!;
							pending.clear();
							const spec = entry[1];
							this.mountVirtualizedChild(
								entry[0],
								spec.src,
								spec.srcdoc,
								spec.name,
							);
						} else {
							type PendingEntry =
								typeof pending extends Map<infer K, infer V> ? [K, V] : never;
							const entries = new Array<PendingEntry>(sz);
							let idx = 0;
							for (const entry of pending) {
								entries[idx++] = entry;
							}
							pending.clear();
							for (let i = 0; i < entries.length; i++) {
								const entry = entries[i];
								const spec = entry[1];
								this.mountVirtualizedChild(
									entry[0],
									spec.src,
									spec.srcdoc,
									spec.name,
								);
							}
						}
					}
				}
				break;
			}
			case WIRE_OP.EVAL_RESULT: {
				const res = frame.payload;
				const id = typeof res.id === 'number' ? res.id : frame.seq;
				const pending = this.pendingEvals.get(id);
				if (pending) {
					this.pendingEvals.delete(id);
					if (res.error) {
						pending.reject(
							new Error(
								typeof res.error === 'string' ? res.error : String(res.error),
							),
						);
					} else {
						pending.resolve(res.value);
					}
				}
				break;
			}
			case WIRE_OP.CHILD_FRAME_CREATE: {
				this.viewport.flush();
				const nodeId = Number(frame.payload.nodeId);
				const src =
					typeof frame.payload.src === 'string' ? frame.payload.src : '';
				const srcdoc =
					typeof frame.payload.srcdoc === 'string' ? frame.payload.srcdoc : '';
				const name =
					typeof frame.payload.name === 'string' ? frame.payload.name : '';
				if (Number.isFinite(nodeId)) {
					if (
						this.isolationValue === 'ad' &&
						this.isBlankChildFrame(src, srcdoc)
					) {
						this.deferredBlankChildren.set(nodeId, { src, srcdoc, name });
					} else {
						this.deferredBlankChildren.delete(nodeId);
						this.mountVirtualizedChild(nodeId, src, srcdoc, name);
					}
				}
				break;
			}
			case WIRE_OP.CHILD_FRAME_NAVIGATE: {
				const nodeId = Number(frame.payload.nodeId);
				const src =
					typeof frame.payload.src === 'string' ? frame.payload.src : '';
				const srcdoc =
					typeof frame.payload.srcdoc === 'string' ? frame.payload.srcdoc : '';
				const name =
					typeof frame.payload.name === 'string' ? frame.payload.name : '';
				const existing = this.children.get(nodeId);
				if (existing) {
					existing.src = src;
					if (name) existing.name = name;
					const willReload =
						Boolean(srcdoc) ||
						!src.trim() ||
						isAboutUrl(src.trim()) ||
						Boolean(this.fetchHtml) ||
						Boolean(this.remoteWorkerUrl);
					if (willReload) {
						this.loadedChildNodeIds.delete(nodeId);
					}
					const childSender = this.childSenders.get(nodeId);
					const sendChildLoad = (html: string, targetUrl: string) => {
						if (childSender) {
							childSender(WIRE_OP.LOAD_HTML, {
								tabId: existing.tabId,
								html,
								url: targetUrl,
							});
							return;
						}
						const buf = encodeWireFrame(WIRE_OP.LOAD_HTML, {
							tabId: existing.tabId,
							html,
							url: targetUrl,
						});
						if (existing.runtime) {
							existing.runtime.handleMessage(buf);
						} else if (existing.handle) {
							existing.handle.postMessage(buf, [buf]);
						}
					};
					const sendRemoteNav =
						this.remoteChildPool && this.remoteWorkerUrl
							? (targetUrl: string) => {
									const payload = {
										kind: 'REMOTE_NAVIGATE',
										type: 'REMOTE_NAVIGATE',
										tabId: existing.tabId,
										url: targetUrl,
										childFrame: true,
										referer: this.urlValue,
									};
									if (childSender) {
										childSender(WIRE_OP.CUSTOM, payload);
										return;
									}
									const buf = encodeWireFrame(WIRE_OP.CUSTOM, payload);
									if (existing.handle) {
										existing.handle.postMessage(buf, [buf]);
									}
								}
							: undefined;
					this.loadVirtualizedChildContent(
						nodeId,
						src,
						srcdoc,
						src || (srcdoc ? this.urlValue || 'about:srcdoc' : 'about:srcdoc'),
						sendChildLoad,
						sendRemoteNav,
					);
				} else if (Number.isFinite(nodeId)) {
					const deferred = this.deferredBlankChildren.get(nodeId);
					if (
						this.isolationValue === 'ad' &&
						this.isBlankChildFrame(src, srcdoc)
					) {
						this.deferredBlankChildren.set(nodeId, {
							src,
							srcdoc,
							name: name || deferred?.name || '',
						});
					} else {
						this.viewport.flush();
						this.deferredBlankChildren.delete(nodeId);
						this.mountVirtualizedChild(
							nodeId,
							src,
							srcdoc,
							name || deferred?.name || '',
						);
					}
				}
				break;
			}
			case WIRE_OP.CHILD_FRAME_REMOVE: {
				const nodeId = Number(frame.payload.nodeId);
				this.pendingChildren.delete(nodeId);
				this.deferredBlankChildren.delete(nodeId);
				this.pendingChildWidgetMessages.delete(nodeId);
				this.loadedChildNodeIds.delete(nodeId);
				const existing = this.children.get(nodeId);
				if (existing) {
					existing.dispose();
					this.children.delete(nodeId);
				}
				break;
			}
			case WIRE_OP.NAVIGATE: {
				const navUrl =
					typeof frame.payload.url === 'string' ? frame.payload.url : '';
				const method =
					typeof frame.payload.method === 'string'
						? frame.payload.method
						: 'GET';
				const body =
					typeof frame.payload.body === 'string'
						? frame.payload.body
						: undefined;
				const contentType =
					typeof frame.payload.contentType === 'string'
						? frame.payload.contentType
						: undefined;
				const target =
					typeof frame.payload.target === 'string'
						? frame.payload.target
						: undefined;
				const targetNodeId =
					typeof frame.payload.targetNodeId === 'number' &&
					Number.isFinite(frame.payload.targetNodeId)
						? frame.payload.targetNodeId
						: undefined;
				if (navUrl && !isJavascriptUrl(navUrl)) {
					const trimmedTarget = target ? target.trim() : '';
					let targetLower: string;
					if (!trimmedTarget) {
						targetLower = '';
					} else if (
						trimmedTarget === '_blank' ||
						trimmedTarget === '_self' ||
						trimmedTarget === '_top' ||
						trimmedTarget === '_parent'
					) {
						targetLower = trimmedTarget;
					} else {
						const tLen = trimmedTarget.length;
						targetLower =
							tLen === 4 || tLen === 6 || tLen === 7
								? trimmedTarget.toLowerCase()
								: trimmedTarget;
					}
					if (targetLower === '_blank' && this.onOpen) {
						this.onOpen({
							url: navUrl,
							target: '_blank',
							features: '',
							noopener: true,
							noreferrer: false,
						});
						break;
					}
					const isNamedTarget =
						trimmedTarget.length > 0 &&
						targetLower !== '_self' &&
						targetLower !== '_top' &&
						targetLower !== '_parent' &&
						targetLower !== '_blank';
					let matchedChild: ShadowFrameChildRecord | undefined;
					if (targetNodeId !== undefined) {
						matchedChild = this.children.get(targetNodeId);
					}
					if (!matchedChild && isNamedTarget) {
						for (const child of this.children.values()) {
							if (child.name === trimmedTarget) {
								matchedChild = child;
								break;
							}
						}
					}
					if (matchedChild) {
						if (this.fetchHtml) {
							const childNodeId = matchedChild.nodeId;
							const effectiveContentType =
								contentType ??
								(isPostMethod(method) && body !== undefined
									? 'application/x-www-form-urlencoded'
									: undefined);
							const headers = effectiveContentType
								? { 'content-type': effectiveContentType }
								: undefined;
							void this.fetchHtml(navUrl, {
								method,
								body,
								headers,
								childFrame: true,
							})
								.then((raw) => {
									if (this.disposed) return;
									const activeChild = this.children.get(childNodeId);
									if (!activeChild) return;
									const html =
										typeof raw === 'string' ? raw : String(raw?.html ?? '');
									const finalUrl =
										typeof raw === 'object' &&
										raw &&
										typeof raw.url === 'string' &&
										raw.url
											? raw.url
											: navUrl;
									activeChild.src = finalUrl;
									const childSender = this.childSenders.get(childNodeId);
									if (childSender) {
										childSender(WIRE_OP.LOAD_HTML, {
											tabId: activeChild.tabId,
											html,
											url: finalUrl,
										});
									} else {
										const buf = encodeWireFrame(WIRE_OP.LOAD_HTML, {
											tabId: activeChild.tabId,
											html,
											url: finalUrl,
										});
										if (activeChild.runtime) {
											activeChild.runtime.handleMessage(buf);
										} else if (activeChild.handle) {
											activeChild.handle.postMessage(buf, [buf]);
										}
									}
								})
								.catch((err) => {
									this.onError?.(
										err instanceof Error ? err : new Error(String(err)),
									);
								});
						}
						break;
					}
					if (isNamedTarget && this.onOpen) {
						this.onOpen({
							url: navUrl,
							target: target!.trim(),
							features: '',
							noopener: false,
							noreferrer: false,
						});
						break;
					}
					if (this.onNavigate) {
						this.onNavigate(navUrl, {
							method,
							body,
							contentType,
							target,
							tabId: this.tabId,
						});
					} else if (this.fetchHtml) {
						const effectiveContentType =
							contentType ??
							(isPostMethod(method) && body !== undefined
								? 'application/x-www-form-urlencoded'
								: undefined);
						const headers = effectiveContentType
							? { 'content-type': effectiveContentType }
							: undefined;
						void this.navigate(navUrl, {
							method,
							body,
							headers,
						}).catch((err) => {
							this.onError?.(
								err instanceof Error ? err : new Error(String(err)),
							);
						});
					}
				}
				break;
			}
			case WIRE_OP.SYNC_DIALOG: {
				const req = parseSyncDialogRequest(frame.payload);
				if (this.dialogBuffer) {
					handleSyncDialogBuffer(this.dialogBuffer, req, this.onDialog);
				} else {
					invokeDialogHandler(req, this.onDialog);
				}
				break;
			}
			case WIRE_OP.SYNC_LAYOUT: {
				const nodeId = Number(frame.payload.nodeId);
				this.viewport.flush();
				const metrics = Number.isFinite(nodeId)
					? this.viewport.measureNodeLayout(nodeId)
					: null;
				if (this.syncLayoutBuffer) {
					handleSyncLayoutBuffer(this.syncLayoutBuffer, metrics);
				}
				break;
			}
			case WIRE_OP.MEDIA_CMD: {
				this.viewport.flush();
				if (frame.payload && typeof frame.payload === 'object') {
					this.viewport.handleMediaCommand(frame.payload);
				}
				break;
			}
			case WIRE_OP.CANVAS_FRAME: {
				this.viewport.flush();
				const p = frame.payload;
				if (p && typeof p === 'object') {
					const nodeId = Number(p.nodeId);
					if (p.bitmap) {
						if (this.disposed) {
							closeBitmapSafe(p.bitmap);
							break;
						}
						(
							this.viewport as unknown as {
								applyCanvasBitmap?: (
									nodeId: number,
									bitmap: ImageBitmap,
								) => void;
							}
						).applyCanvasBitmap?.(nodeId, p.bitmap as ImageBitmap);
						break;
					}
					const width = Number(p.width);
					const height = Number(p.height);
					const rawPixels = p.pixels;
					const pixels =
						rawPixels instanceof Uint8Array
							? rawPixels
							: rawPixels instanceof ArrayBuffer
								? new Uint8Array(rawPixels)
								: ArrayBuffer.isView(rawPixels)
									? new Uint8Array(
											rawPixels.buffer,
											rawPixels.byteOffset,
											rawPixels.byteLength,
										)
									: null;
					if (pixels) {
						this.viewport.applyCanvasFrame(nodeId, width, height, pixels);
					}
				}
				break;
			}
			case WIRE_OP.WS_CMD: {
				if (frame.payload && typeof frame.payload === 'object') {
					this.handleWsCommand(frame.payload, this.webSockets, (ev) =>
						this.sendWsEventToWorker(ev),
					);
				}
				break;
			}
			case WIRE_OP.CUSTOM: {
				const customKind =
					typeof frame.payload.type === 'string'
						? frame.payload.type
						: typeof frame.payload.kind === 'string'
							? frame.payload.kind
							: '';
				if (customKind === 'OBSERVE_LAYOUT') {
					const nodeId = Number(frame.payload.nodeId);
					if (Number.isFinite(nodeId) && nodeId > 0) {
						this.viewport.observeLayout(nodeId);
					}
				} else if (customKind === 'UNOBSERVE_LAYOUT') {
					const nodeId = Number(frame.payload.nodeId);
					if (Number.isFinite(nodeId) && nodeId > 0) {
						this.viewport.unobserveLayout(nodeId);
					}
				} else if (customKind === 'FETCH_RESOURCE') {
					this.handleFetchResourceRequest(
						frame.payload,
						(reply) => this.sendToWorker(WIRE_OP.CUSTOM, reply),
						(reqId, bytes) => this.sendRawResourceBytesToWorker(reqId, bytes),
					);
				} else if (customKind === 'FETCH_BINARY_RESOURCE') {
					this.handleFetchBinaryResourceRequest(frame.payload, (reply) =>
						this.sendToWorker(WIRE_OP.CUSTOM, reply),
					);
				} else if (customKind === 'FETCH_STREAM_ABORT') {
					const abortReqId = Number(frame.payload.requestId);
					const ctrl = this.activeStreamFetchAborts.get(abortReqId);
					if (ctrl) {
						this.activeStreamFetchAborts.delete(abortReqId);
						try {
							ctrl.abort();
						} catch {
							// Ignore abort errors.
						}
					}
				} else if (customKind === 'WINDOW_OPEN') {
					const openUrl =
						typeof frame.payload.url === 'string'
							? frame.payload.url
							: 'about:blank';
					if (isJavascriptUrl(openUrl)) {
						break;
					}
					const openReq: WorkerOpenRequest = {
						url: openUrl,
						target:
							typeof frame.payload.target === 'string'
								? frame.payload.target
								: '_blank',
						features:
							typeof frame.payload.features === 'string'
								? frame.payload.features
								: '',
						noopener: Boolean(frame.payload.noopener),
						noreferrer: Boolean(frame.payload.noreferrer),
					};
					if (
						typeof frame.payload.popupId === 'string' &&
						frame.payload.popupId
					) {
						Object.defineProperty(openReq, 'popupId', {
							value: frame.payload.popupId,
							enumerable: false,
							configurable: true,
						});
					}
					this.onOpen?.(openReq);
				} else if (customKind === 'FRAME_MESSAGE') {
					const targetOrigin =
						typeof frame.payload.targetOrigin === 'string'
							? frame.payload.targetOrigin
							: undefined;
					this.onFrameMessage?.(frame.payload.data, targetOrigin);
				} else if (isWidgetBridgeEnvelope(frame.payload)) {
					const targetNodeId = Number(frame.payload.nodeId);
					if (Number.isFinite(targetNodeId) && targetNodeId > 0) {
						const sender = this.childSenders.get(targetNodeId);
						const childRec = this.children.get(targetNodeId);
						const isFrameInit =
							frame.payload.kind === WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE;
						const hasQueued =
							(this.pendingChildWidgetMessages.get(targetNodeId)?.length ?? 0) >
							0;
						const readyToDeliver =
							Boolean(sender && childRec) &&
							!hasQueued &&
							(!isFrameInit || this.loadedChildNodeIds.has(targetNodeId));
						if (readyToDeliver && sender && childRec) {
							sender(WIRE_OP.CUSTOM, {
								...frame.payload,
								tabId: childRec.tabId,
							});
						} else {
							let q = this.pendingChildWidgetMessages.get(targetNodeId);
							if (!q) {
								q = [];
								this.pendingChildWidgetMessages.set(targetNodeId, q);
							}
							if (q.length < 64) {
								q.push(frame.payload as unknown as Record<string, unknown>);
							}
						}
					}
				} else if (customKind === 'OPENER_POST_MESSAGE') {
					if (this.openerLink && !this.openerLink.opener.disposed) {
						const sourceOrigin =
							typeof frame.payload.sourceOrigin === 'string'
								? frame.payload.sourceOrigin
								: this.originValue;
						const targetOrigin =
							typeof frame.payload.targetOrigin === 'string'
								? frame.payload.targetOrigin
								: '*';
						this.openerLink.opener.receivePopupPostMessage(
							this.openerLink.popupId,
							frame.payload.data,
							sourceOrigin,
							targetOrigin,
						);
					}
				} else if (customKind === 'POPUP_POST_MESSAGE') {
					const popupId =
						typeof frame.payload.popupId === 'string'
							? frame.payload.popupId
							: '';
					const popup = popupId ? this.openedPopups.get(popupId) : undefined;
					if (popup && !popup.disposed) {
						const sourceOrigin =
							typeof frame.payload.sourceOrigin === 'string'
								? frame.payload.sourceOrigin
								: this.originValue;
						const targetOrigin =
							typeof frame.payload.targetOrigin === 'string'
								? frame.payload.targetOrigin
								: '*';
						popup.receiveOpenerPostMessage(
							frame.payload.data,
							sourceOrigin,
							targetOrigin,
						);
					}
				} else if (customKind === 'POPUP_CLOSE') {
					const popupId =
						typeof frame.payload.popupId === 'string'
							? frame.payload.popupId
							: '';
					if (popupId) {
						const popup = this.openedPopups.get(popupId);
						this.openedPopups.delete(popupId);
						popup?.closeFromOpener();
					} else if (this.openerLink) {
						const link = this.openerLink;
						this.openerLink = null;
						link.opener.notifyPopupClosed(link.popupId);
						link.hooks?.onClose?.();
					}
				} else if (customKind === 'POPUP_FOCUS') {
					const popupId =
						typeof frame.payload.popupId === 'string'
							? frame.payload.popupId
							: '';
					if (popupId) {
						this.openedPopups.get(popupId)?.focusFromOpener();
					}
				} else if (customKind === 'POPUP_NAVIGATE') {
					const popupId =
						typeof frame.payload.popupId === 'string'
							? frame.payload.popupId
							: '';
					const navUrl =
						typeof frame.payload.url === 'string' ? frame.payload.url : '';
					if (popupId && navUrl && !isJavascriptUrl(navUrl)) {
						this.openedPopups.get(popupId)?.navigateFromOpener(navUrl);
					}
				} else if (customKind === 'TITLE_CHANGE') {
					const nextTitle =
						typeof frame.payload.title === 'string'
							? frame.payload.title
							: String(frame.payload.title ?? '');
					if (nextTitle !== this.titleValue) {
						this.titleValue = nextTitle;
						this.onTitleChange?.(nextTitle);
					}
				} else if (customKind === 'PAGE_META') {
					const nextIcon =
						typeof frame.payload.icon === 'string' && frame.payload.icon
							? frame.payload.icon
							: null;
					const nextDesc =
						typeof frame.payload.description === 'string' &&
						frame.payload.description
							? frame.payload.description
							: null;
					const nextThemeColor =
						typeof frame.payload.themeColor === 'string' &&
						frame.payload.themeColor
							? frame.payload.themeColor
							: null;
					const nextPageColorScheme =
						typeof frame.payload.pageColorScheme === 'string' &&
						frame.payload.pageColorScheme
							? frame.payload.pageColorScheme
							: null;
					const iconChanged = nextIcon !== this.iconValue;
					const themeColorChanged = nextThemeColor !== this.themeColorValue;
					const pageColorSchemeChanged =
						nextPageColorScheme !== this.pageColorSchemeValue;
					this.iconValue = nextIcon;
					this.descriptionValue = nextDesc;
					this.themeColorValue = nextThemeColor;
					this.pageColorSchemeValue = nextPageColorScheme;
					if (pageColorSchemeChanged) {
						this.viewport.setPageColorScheme(nextPageColorScheme);
					}
					if (iconChanged) {
						this.onIconChange?.(nextIcon);
					}
					if (themeColorChanged) {
						this.onThemeColorChange?.(nextThemeColor);
					}
				} else if (customKind === 'URL_CHANGE') {
					const nextUrl =
						typeof frame.payload.url === 'string' ? frame.payload.url : '';
					const replace = Boolean(frame.payload.replace);
					if (
						nextUrl &&
						!isJavascriptUrl(nextUrl) &&
						nextUrl !== this.urlValue
					) {
						const prevFastPath = fastPathnameOf(this.urlValue);
						const nextFastPath =
							prevFastPath !== null ? fastPathnameOf(nextUrl) : null;
						let pathnameChanged: boolean;
						if (prevFastPath !== null && nextFastPath !== null) {
							pathnameChanged = prevFastPath !== nextFastPath;
						} else {
							try {
								const prevParsed = new URL(this.urlValue);
								const nextParsed = new URL(nextUrl, this.urlValue);
								pathnameChanged = prevParsed.pathname !== nextParsed.pathname;
							} catch {
								pathnameChanged = true;
							}
						}
						this.urlValue = nextUrl;
						this.originValue = originOf(nextUrl);
						this.viewport.setBaseUrl(nextUrl);
						if (
							pathnameChanged &&
							this.activeEdgeBundleNavGen === this.navGeneration
						) {
							this.activeEdgeBundleNavGen = -1;
							this.activeBundleManifestReceived = true;
							this.flushManifestWaiters();
						}
						this.recordHistory(nextUrl, replace ? 'replace' : 'push');
						if (this.openerLink) {
							this.openerLink.opener.notifyPopupNavigated(
								this.openerLink.popupId,
								nextUrl,
							);
						}
						this.onUrlChange?.(nextUrl, { replace });
					}
				} else if (customKind === 'MIGRATE_TO_BROWSER') {
					this.handleMigrateToBrowser(frame.payload);
				} else if (customKind === 'MIGRATE_TO_REMOTE') {
					this.handleMigrateToRemote(frame.payload);
				} else if (
					this.remoteSidecar &&
					(customKind === 'REMOTE_WORKER_SPAWN' ||
						customKind === 'REMOTE_WORKER_POST' ||
						customKind === 'REMOTE_WORKER_TERMINATE' ||
						customKind === 'REMOTE_SW_REGISTER' ||
						customKind === 'REMOTE_SW_POST')
				) {
					try {
						this.remoteSidecar.postMessage(
							encodeWireFrame(WIRE_OP.CUSTOM, frame.payload),
						);
					} catch {
						// Ignore send errors if remote sidecar already closed.
					}
				} else if (customKind === 'COOKIE_CHANGE') {
					const cookie =
						typeof frame.payload.cookie === 'string'
							? frame.payload.cookie
							: '';
					const rawCookie =
						typeof frame.payload.rawCookie === 'string'
							? frame.payload.rawCookie
							: undefined;
					this.currentCookies = cookie;
					this.onCookieChange?.(cookie, rawCookie);
				} else if (customKind === 'LOCAL_STORAGE_CHANGE') {
					const lsOrigin =
						typeof frame.payload.origin === 'string' && frame.payload.origin
							? frame.payload.origin
							: this.originValue;
					const lsKey =
						typeof frame.payload.key === 'string' ? frame.payload.key : null;
					const lsVal =
						typeof frame.payload.value === 'string'
							? frame.payload.value
							: null;
					if (lsOrigin && lsOrigin !== 'null') {
						this.recordLocalStorageEntry(lsOrigin, lsKey, lsVal);
						this.onLocalStorageChange?.(lsOrigin, lsKey, lsVal);
					}
				} else if (customKind === 'AD_SLOT') {
					this.viewport.flush();
					this.onAdSlot?.(frame.payload.slot ?? frame.payload);
				} else if (customKind === 'LOAD_STATE') {
					this.setLoading(Boolean(frame.payload.loading));
				} else if (customKind === 'RENDER_GATE') {
					if (!frame.payload.blocked) this.viewport.flush();
					this.viewport.setRenderBlocked(Boolean(frame.payload.blocked));
				} else if (customKind === 'PAINT_FRAME') {
					const pfWidth = Number(frame.payload.width);
					const pfHeight = Number(frame.payload.height);
					const pfCodec =
						typeof frame.payload.codec === 'string'
							? frame.payload.codec
							: 'png';
					const pfRaw = frame.payload.data;
					const pfData =
						pfRaw instanceof Uint8Array
							? pfRaw
							: pfRaw instanceof ArrayBuffer
								? new Uint8Array(pfRaw)
								: ArrayBuffer.isView(pfRaw)
									? new Uint8Array(
											pfRaw.buffer,
											pfRaw.byteOffset,
											pfRaw.byteLength,
										)
									: null;
					if (
						pfData &&
						Number.isFinite(pfWidth) &&
						Number.isFinite(pfHeight) &&
						pfWidth > 0 &&
						pfHeight > 0
					) {
						this.viewport.applyPaintFrame({
							codec: pfCodec,
							width: pfWidth,
							height: pfHeight,
							data: pfData,
							frameId:
								typeof frame.payload.frameId === 'number'
									? frame.payload.frameId
									: undefined,
							timestampUs:
								typeof frame.payload.timestampUs === 'number'
									? frame.payload.timestampUs
									: undefined,
							keyframe:
								typeof frame.payload.keyframe === 'boolean'
									? frame.payload.keyframe
									: undefined,
							codecString:
								typeof frame.payload.codecString === 'string'
									? frame.payload.codecString
									: undefined,
						});
					}
				} else if (customKind === 'FOCUS_CMD') {
					this.viewport.flush();
					const focusNodeId = Number(frame.payload.nodeId);
					if (Number.isFinite(focusNodeId) && focusNodeId > 0) {
						this.viewport.applyFocusCommand(
							focusNodeId,
							Boolean(frame.payload.focused),
						);
					}
				} else if (
					customKind === 'popover_cmd' ||
					customKind === 'POPOVER_CMD'
				) {
					this.viewport.flush();
					const popNodeId = Number(frame.payload.nodeId);
					if (Number.isFinite(popNodeId) && popNodeId > 0) {
						this.viewport.applyPopoverCommand(
							popNodeId,
							Boolean(frame.payload.open),
						);
					}
				} else if (
					customKind === 'dialog_modal' ||
					customKind === 'DIALOG_MODAL'
				) {
					this.viewport.flush();
					const dialogNodeId = Number(frame.payload.nodeId);
					if (Number.isFinite(dialogNodeId) && dialogNodeId > 0) {
						this.viewport.applyDialogModalCommand(
							dialogNodeId,
							Boolean(frame.payload.modal),
						);
					}
				} else if (customKind === 'WEBSTORE_API') {
					const requestId = Number(frame.payload.requestId);
					const area =
						frame.payload.area === 'management'
							? 'management'
							: 'webstorePrivate';
					const call =
						typeof frame.payload.call === 'string' ? frame.payload.call : '';
					if (
						call === 'beginInstallWithManifest3' ||
						call === 'completeInstall' ||
						call === 'install' ||
						call === 'uninstall'
					) {
						this.webStoreActionCount += 1;
					}
					const args = Array.isArray(frame.payload.args)
						? frame.payload.args
						: [];
					const reply = (res: {
						value?: unknown;
						error?: string;
						result?: unknown;
					}) => {
						if (this.disposed) return;
						this.sendToWorker(WIRE_OP.CUSTOM, {
							kind: 'WEBSTORE_API_RESULT',
							type: 'WEBSTORE_API_RESULT',
							requestId,
							...res,
						});
					};
					if (!this.onWebStoreApi) {
						reply({ error: 'Web Store API is not available' });
					} else {
						void this.onWebStoreApi(area, call, args).then(
							(res) => reply(res ?? {}),
							(err) =>
								reply({
									error:
										err instanceof Error
											? err.message
											: String(err ?? 'Web Store API error'),
								}),
						);
					}
				} else if (customKind === 'VALUE_SYNC') {
					const valNodeId = Number(frame.payload.nodeId);
					if (
						Number.isFinite(valNodeId) &&
						valNodeId > 0 &&
						typeof frame.payload.value === 'string'
					) {
						this.viewport.applyValueSync(valNodeId, frame.payload.value);
					}
				}
				break;
			}
			case WIRE_OP.ERROR: {
				const msg =
					typeof frame.payload.message === 'string'
						? frame.payload.message
						: 'VdomWorkerRuntime error';
				this.onError?.(new Error(msg));
				break;
			}
			default:
				break;
		}
	}

	private handleFetchResourceRequest(
		payload: Record<string, unknown>,
		sendReply: (reply: Record<string, unknown>) => void,
		sendRawBytes?: (requestId: number, bytes: Uint8Array) => boolean,
	): void {
		const requestId = Number(payload.requestId);
		const resUrl = typeof payload.url === 'string' ? payload.url : '';
		const resourceKind =
			payload.resourceKind === 'script' ||
			payload.resourceKind === 'stylesheet' ||
			payload.resourceKind === 'fetch'
				? payload.resourceKind
				: 'fetch';
		const loader = this.resolveResourceLoader();
		if (!resUrl) {
			sendReply({
				kind: 'FETCH_RESOURCE_RESULT',
				requestId,
				ok: false,
				error: 'Missing resource URL',
			});
			return;
		}
		let parsedResUrl: URL;
		try {
			parsedResUrl = new URL(resUrl, this.urlValue);
		} catch {
			sendReply({
				kind: 'FETCH_RESOURCE_RESULT',
				requestId,
				ok: false,
				error: `Invalid resource URL: ${resUrl}`,
			});
			return;
		}
		if (
			parsedResUrl.protocol !== 'http:' &&
			parsedResUrl.protocol !== 'https:'
		) {
			sendReply({
				kind: 'FETCH_RESOURCE_RESULT',
				requestId,
				ok: false,
				error: `Unsupported URL scheme: ${parsedResUrl.protocol}`,
			});
			return;
		}
		const rawMethod =
			typeof payload.method === 'string' ? payload.method : 'GET';
		const method =
			rawMethod === 'GET' ||
			rawMethod === 'POST' ||
			rawMethod === 'HEAD' ||
			rawMethod === 'PUT' ||
			rawMethod === 'DELETE' ||
			rawMethod === 'OPTIONS' ||
			rawMethod === 'PATCH'
				? rawMethod
				: rawMethod.toUpperCase();
		const headers =
			payload.headers && typeof payload.headers === 'object'
				? (payload.headers as Record<string, string>)
				: undefined;
		const body = typeof payload.body === 'string' ? payload.body : undefined;
		const dispatchNetworkFetch = () => {
			const networkLoader: VdomResourceLoader | undefined = this.fetchResource
				? this.fetchResource
				: this.fetchHtml
					? async (u: string) => {
							const raw = await this.fetchHtml!(u);
							return typeof raw === 'string' ? raw : String(raw?.html ?? '');
						}
					: loader;
			if (!networkLoader) {
				sendReply({
					kind: 'FETCH_RESOURCE_RESULT',
					requestId,
					ok: false,
					error: 'No fetchResource loader configured',
				});
				return;
			}
			const canDedupe =
				method === 'GET' &&
				(resourceKind === 'stylesheet' || resourceKind === 'script') &&
				!headers &&
				body === undefined;
			const dedupeKey = canDedupe
				? `${this.blobCacheGen}\0${resourceKind}\0${parsedResUrl.href}`
				: '';
			let pending = dedupeKey
				? this.inflightResourceFetches.get(dedupeKey)
				: undefined;
			const reqGen = this.navGeneration;
			const navSignal = this.navAbortController?.signal;
			if (!pending) {
				const linked = createLinkedAbortTimeout(
					navSignal,
					RESOURCE_FETCH_TIMEOUT_MS,
				);
				pending = raceWithAbort(
					networkLoader(parsedResUrl.href, {
						kind: resourceKind,
						method,
						headers,
						body,
						signal: linked.controller.signal,
					} as Parameters<VdomResourceLoader>[1]),
					linked.controller.signal,
					() =>
						linked.timedOut()
							? 'Resource fetch timed out'
							: 'Navigation cancelled resource fetch',
				).finally(() => {
					linked.cleanup();
				});
				if (dedupeKey) {
					this.inflightResourceFetches.set(dedupeKey, pending);
					const cleanupInflight = (): void => {
						if (this.inflightResourceFetches.get(dedupeKey) === pending) {
							this.inflightResourceFetches.delete(dedupeKey);
						}
					};
					pending.then(cleanupInflight, cleanupInflight);
				}
			}
			void pending.then(
				(text) => {
					if (this.disposed || reqGen !== this.navGeneration) return;
					sendReply({
						kind: 'FETCH_RESOURCE_RESULT',
						requestId,
						ok: true,
						text: String(text ?? ''),
					});
				},
				(err) => {
					if (this.disposed || reqGen !== this.navGeneration) return;
					sendReply({
						kind: 'FETCH_RESOURCE_RESULT',
						requestId,
						ok: false,
						error:
							err instanceof Error
								? err.message
								: String(err ?? 'Resource fetch failed'),
					});
				},
			);
		};
		if (method === 'GET' && body === undefined) {
			const replyPreloadedText = (preloaded: PreloadedEdgeResource) => {
				if (preloaded.text !== undefined) {
					sendReply({
						kind: 'FETCH_RESOURCE_RESULT',
						requestId,
						ok: true,
						text: preloaded.text,
					});
					return;
				}
				if (preloaded.body) {
					if (sendRawBytes && sendRawBytes(requestId, preloaded.body)) {
						return;
					}
					sendReply({
						kind: 'FETCH_RESOURCE_RESULT',
						requestId,
						ok: true,
						text: edgeTextDecoder.decode(preloaded.body),
					});
					return;
				}
				const reqGen = this.navGeneration;
				void this.readPreloadedEdgeBody(preloaded).then((bytes) => {
					if (this.disposed || reqGen !== this.navGeneration) return;
					if (bytes) {
						if (sendRawBytes && sendRawBytes(requestId, bytes)) {
							return;
						}
						sendReply({
							kind: 'FETCH_RESOURCE_RESULT',
							requestId,
							ok: true,
							text: edgeTextDecoder.decode(bytes),
						});
						return;
					}
					dispatchNetworkFetch();
				});
			};
			const preloaded = this.getPreloadedEdgeResource(parsedResUrl.href);
			if (preloaded) {
				replyPreloadedText(preloaded);
				return;
			}
			if (this.activeEdgeBundleNavGen === this.navGeneration) {
				const reqGen = this.navGeneration;
				void this.waitForEdgeBundleResource(parsedResUrl.href).then((hit) => {
					if (this.disposed || reqGen !== this.navGeneration) return;
					if (hit) {
						replyPreloadedText(hit);
						return;
					}
					dispatchNetworkFetch();
				});
				return;
			}
		}
		dispatchNetworkFetch();
	}

	private handleFetchBinaryResourceRequest(
		payload: Record<string, unknown>,
		sendReply: (reply: Record<string, unknown>) => void,
	): void {
		const requestId = Number(payload.requestId);
		const resUrl = typeof payload.url === 'string' ? payload.url : '';
		const loader = this.resolveBinaryResourceLoader(true, false);
		if (!resUrl) {
			sendReply({
				type: 'FETCH_BINARY_RESOURCE_RESULT',
				kind: 'FETCH_BINARY_RESOURCE_RESULT',
				requestId,
				ok: false,
				error: 'Missing resource URL',
			});
			return;
		}
		let parsedBinUrl: URL;
		try {
			parsedBinUrl = new URL(resUrl, this.urlValue);
		} catch {
			sendReply({
				type: 'FETCH_BINARY_RESOURCE_RESULT',
				kind: 'FETCH_BINARY_RESOURCE_RESULT',
				requestId,
				ok: false,
				error: `Invalid binary resource URL: ${resUrl}`,
			});
			return;
		}
		if (
			parsedBinUrl.protocol !== 'http:' &&
			parsedBinUrl.protocol !== 'https:'
		) {
			sendReply({
				type: 'FETCH_BINARY_RESOURCE_RESULT',
				kind: 'FETCH_BINARY_RESOURCE_RESULT',
				requestId,
				ok: false,
				error: `Unsupported URL scheme: ${parsedBinUrl.protocol}`,
			});
			return;
		}
		const method = typeof payload.method === 'string' ? payload.method : 'GET';
		const headers =
			payload.headers && typeof payload.headers === 'object'
				? (payload.headers as Record<string, string>)
				: undefined;
		let body: string | Uint8Array | undefined;
		if (
			typeof payload.body === 'string' ||
			payload.body instanceof Uint8Array
		) {
			body = payload.body;
		} else if (payload.body instanceof ArrayBuffer) {
			body = new Uint8Array(payload.body);
		} else if (ArrayBuffer.isView(payload.body)) {
			const view = payload.body as ArrayBufferView;
			const copy = new Uint8Array(view.byteLength);
			copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
			body = copy;
		}
		const replyPreloadedBinary = (
			preloaded: PreloadedEdgeResource,
			fallback: () => void,
		) => {
			const sendBytes = (bytes: Uint8Array) => {
				const hdrObj: Record<string, string> = Object.create(null);
				for (const [k, v] of preloaded.headers) {
					hdrObj[k.toLowerCase()] = v;
				}
				if (preloaded.contentType && !hdrObj['content-type']) {
					hdrObj['content-type'] = preloaded.contentType;
				}
				sendReply({
					type: 'FETCH_BINARY_RESOURCE_RESULT',
					kind: 'FETCH_BINARY_RESOURCE_RESULT',
					requestId,
					ok: true,
					status: preloaded.status,
					statusText: 'OK',
					url: preloaded.url,
					headers: hdrObj,
					body: bytes,
				});
			};
			if (preloaded.body) {
				sendBytes(preloaded.body);
				return;
			}
			const reqGen = this.navGeneration;
			void this.readPreloadedEdgeBody(preloaded).then((bytes) => {
				if (this.disposed || reqGen !== this.navGeneration) return;
				if (bytes) {
					sendBytes(bytes);
					return;
				}
				fallback();
			});
		};
		const dispatchBinaryNetworkFetch = () => {
			if (!loader) {
				sendReply({
					type: 'FETCH_BINARY_RESOURCE_RESULT',
					kind: 'FETCH_BINARY_RESOURCE_RESULT',
					requestId,
					ok: false,
					error: 'No fetchBinaryResource loader configured',
				});
				return;
			}
			const reqGen = this.navGeneration;
			const navSignal = this.navAbortController?.signal;
			const wantStream = payload.stream === true;
			const reqAbort = new AbortController();
			const onNavAbort = () => {
				try {
					reqAbort.abort();
				} catch {
					// Ignore abort errors.
				}
			};
			if (navSignal) {
				if (navSignal.aborted) {
					reqAbort.abort();
				} else {
					navSignal.addEventListener('abort', onNavAbort, { once: true });
				}
			}
			this.activeStreamFetchAborts.set(requestId, reqAbort);
			const cleanupReqAbort = () => {
				this.activeStreamFetchAborts.delete(requestId);
				if (navSignal) {
					navSignal.removeEventListener('abort', onNavAbort);
				}
			};
			const hasCustomHeader = this.#hasCustomCoalesceHeader(headers);
			const canCoalesceGet =
				!wantStream &&
				isGetMethod(method) &&
				body === undefined &&
				!hasCustomHeader;
			const reqInit = {
				method,
				headers,
				body,
				signal: reqAbort.signal,
			} as Parameters<WorkerBinaryFetchFn>[1] & { stream?: boolean };
			if (wantStream) reqInit.stream = true;
			let binReqPromise: Promise<Awaited<ReturnType<WorkerBinaryFetchFn>>>;
			if (wantStream && this.fetchBinaryResource) {
				// Bypass the image/asset fetch queue for page-initiated fetch()/XHR so
				// streaming AI Mode / SSE / API requests are never starved behind images
				// or coalesced onto a single-consumer ReadableStream.
				binReqPromise = this.fetchBinaryResource(parsedBinUrl.href, reqInit);
			} else if (canCoalesceGet) {
				let shared = this.inflightBinaryGets.get(parsedBinUrl.href);
				if (!shared) {
					// Avoid binding a single caller's AbortSignal onto a shared GET entry.
					const sharedInit = {
						method,
						headers,
						body,
					} as Parameters<WorkerBinaryFetchFn>[1];
					const created = loader(parsedBinUrl.href, sharedInit);
					const cleanupInflight = (): void => {
						if (this.inflightBinaryGets.get(parsedBinUrl.href) === created) {
							this.inflightBinaryGets.delete(parsedBinUrl.href);
						}
					};
					created.then(cleanupInflight, cleanupInflight);
					this.inflightBinaryGets.set(parsedBinUrl.href, created);
					shared = created;
				}
				binReqPromise = raceWithAbort(
					shared,
					reqAbort.signal,
					() => 'Binary fetch aborted',
				);
			} else {
				binReqPromise = loader(parsedBinUrl.href, reqInit);
			}
			void binReqPromise.then(
				(result) => {
					if (
						this.disposed ||
						reqGen !== this.navGeneration ||
						reqAbort.signal.aborted
					) {
						cleanupReqAbort();
						if (
							result.bodyStream &&
							typeof result.bodyStream.cancel === 'function'
						) {
							result.bodyStream.cancel().catch(() => {});
						}
						return;
					}
					const statusCode = Number(result.status);
					if (
						result.bodyStream &&
						typeof result.bodyStream.getReader === 'function'
					) {
						sendReply({
							type: 'FETCH_STREAM_START',
							kind: 'FETCH_STREAM_START',
							requestId,
							ok: true,
							result: {
								status: Number.isFinite(statusCode) ? statusCode : 200,
								statusText: String(result.statusText ?? 'OK'),
								url: String(result.url || resUrl),
								headers: result.headers ?? {},
							},
						});
						const reader = result.bodyStream.getReader();
						let idleTimedOut = false;
						const onStreamAbort = () => {
							reader.cancel().catch(() => {});
						};
						reqAbort.signal.addEventListener('abort', onStreamAbort, {
							once: true,
						});
						const readWithIdleTimeout = () =>
							new Promise<ReadableStreamReadResult<Uint8Array>>(
								(resolve, reject) => {
									let settled = false;
									const idleTimer = setTimeout(() => {
										if (settled) return;
										settled = true;
										idleTimedOut = true;
										try {
											reqAbort.abort();
										} catch {
											// Ignore abort errors.
										}
										reject(new Error('Stream idle read timeout'));
									}, STREAM_IDLE_READ_TIMEOUT_MS);
									unrefTimerIfPossible(idleTimer);
									reader.read().then(
										(chunkRes) => {
											if (settled) return;
											settled = true;
											clearTimeout(idleTimer);
											resolve(chunkRes);
										},
										(err) => {
											if (settled) return;
											settled = true;
											clearTimeout(idleTimer);
											reject(err);
										},
									);
								},
							);
						void (async () => {
							try {
								while (true) {
									if (
										this.disposed ||
										reqGen !== this.navGeneration ||
										reqAbort.signal.aborted
									) {
										await reader.cancel().catch(() => {});
										return;
									}
									const { done, value } = await readWithIdleTimeout();
									if (done) break;
									if (
										this.disposed ||
										reqGen !== this.navGeneration ||
										reqAbort.signal.aborted
									) {
										await reader.cancel().catch(() => {});
										return;
									}
									if (value && value.byteLength > 0) {
										sendReply({
											type: 'FETCH_STREAM_CHUNK',
											kind: 'FETCH_STREAM_CHUNK',
											requestId,
											chunk: value,
										});
									}
								}
								if (
									!this.disposed &&
									reqGen === this.navGeneration &&
									!reqAbort.signal.aborted
								) {
									sendReply({
										type: 'FETCH_STREAM_END',
										kind: 'FETCH_STREAM_END',
										requestId,
									});
								}
							} catch (err) {
								if (
									!this.disposed &&
									reqGen === this.navGeneration &&
									(!reqAbort.signal.aborted || idleTimedOut)
								) {
									sendReply({
										type: 'FETCH_STREAM_ERROR',
										kind: 'FETCH_STREAM_ERROR',
										requestId,
										error:
											err instanceof Error
												? err.message
												: String(err ?? 'Stream read failed'),
									});
								}
							} finally {
								reqAbort.signal.removeEventListener('abort', onStreamAbort);
								reader.releaseLock();
								cleanupReqAbort();
							}
						})();
						return;
					}
					cleanupReqAbort();
					const rawBody =
						result.body instanceof Uint8Array
							? result.body
							: new Uint8Array(result.body ?? 0);
					sendReply({
						type: 'FETCH_BINARY_RESOURCE_RESULT',
						kind: 'FETCH_BINARY_RESOURCE_RESULT',
						requestId,
						ok: true,
						result: {
							status: Number.isFinite(statusCode) ? statusCode : 200,
							statusText: String(result.statusText ?? 'OK'),
							url: String(result.url || resUrl),
							headers: result.headers ?? {},
							body: rawBody,
						},
					});
				},
				(err) => {
					cleanupReqAbort();
					if (this.disposed || reqGen !== this.navGeneration) return;
					sendReply({
						type: 'FETCH_BINARY_RESOURCE_RESULT',
						kind: 'FETCH_BINARY_RESOURCE_RESULT',
						requestId,
						ok: false,
						error:
							err instanceof Error
								? err.message
								: String(err ?? 'Binary resource fetch failed'),
					});
				},
			);
		};
		if (isGetMethod(method) && body === undefined) {
			const preloaded = this.getPreloadedEdgeResource(parsedBinUrl.href);
			if (preloaded) {
				replyPreloadedBinary(preloaded, dispatchBinaryNetworkFetch);
				return;
			}
			if (this.activeEdgeBundleNavGen === this.navGeneration) {
				const reqGen = this.navGeneration;
				void this.waitForEdgeBundleResource(parsedBinUrl.href).then((hit) => {
					if (this.disposed || reqGen !== this.navGeneration) return;
					if (hit) {
						replyPreloadedBinary(hit, dispatchBinaryNetworkFetch);
						return;
					}
					dispatchBinaryNetworkFetch();
				});
				return;
			}
		}
		dispatchBinaryNetworkFetch();
	}

	private handleWsCommand(
		payload: Record<string, unknown>,
		sockets: Map<number, ShadowWebSocketEntry>,
		sendWsEvent: (ev: Record<string, unknown>) => void,
		originOverride?: string,
	): void {
		if (this.disposed) return;
		const op = typeof payload.op === 'string' ? payload.op : '';
		const wsId = Number(payload.wsId);
		if (!Number.isFinite(wsId)) return;

		if (op === 'ws_open') {
			const wsUrl = typeof payload.url === 'string' ? payload.url : '';
			let protocols: string[];
			if (Array.isArray(payload.protocols)) {
				const rawProtos = payload.protocols;
				if (rawProtos.length === 0) {
					protocols = [];
				} else {
					protocols = new Array(rawProtos.length);
					for (let i = 0; i < rawProtos.length; i++) {
						const p = rawProtos[i];
						protocols[i] = typeof p === 'string' ? p : String(p);
					}
				}
			} else if (typeof payload.protocols === 'string' && payload.protocols) {
				protocols = [payload.protocols];
			} else {
				protocols = [];
			}
			const prev = sockets.get(wsId);
			sockets.delete(wsId);
			if (prev) {
				try {
					prev.close(1000, 'replaced');
				} catch {
					// Ignore close errors.
				}
			}
			let socketEntry: ShadowWebSocketEntry | null = null;
			let registered = false;
			let entryClosed = false;
			const isStale = (): boolean =>
				this.disposed || (registered && sockets.get(wsId) !== socketEntry);
			const onopen = (protocol: string, extensions: string): void => {
				if (isStale()) return;
				sendWsEvent({
					type: 'open',
					wsId,
					protocol: typeof protocol === 'string' ? protocol : '',
					extensions: typeof extensions === 'string' ? extensions : '',
				});
			};
			const onmessage = (
				rawData: string | ArrayBuffer | Blob | Uint8Array,
			): void => {
				if (isStale()) return;
				if (typeof rawData === 'string') {
					sendWsEvent({ type: 'message', wsId, data: rawData });
					return;
				}
				if (rawData instanceof ArrayBuffer) {
					sendWsEvent({ type: 'message', wsId, data: rawData });
					return;
				}
				if (rawData instanceof Uint8Array) {
					if (
						rawData.byteOffset === 0 &&
						rawData.byteLength === rawData.buffer.byteLength
					) {
						sendWsEvent({ type: 'message', wsId, data: rawData });
					} else {
						const copy = new Uint8Array(rawData.byteLength);
						copy.set(rawData);
						sendWsEvent({ type: 'message', wsId, data: copy });
					}
					return;
				}
				if (ArrayBuffer.isView(rawData)) {
					const view = rawData as ArrayBufferView;
					const copy = new Uint8Array(view.byteLength);
					copy.set(
						new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
					);
					sendWsEvent({
						type: 'message',
						wsId,
						data: copy,
					});
					return;
				}
				if (typeof Blob !== 'undefined' && rawData instanceof Blob) {
					void rawData.arrayBuffer().then((buf) => {
						if (isStale() || !sockets.has(wsId)) return;
						sendWsEvent({
							type: 'message',
							wsId,
							data: buf,
						});
					});
				}
			};
			const onclose = (code: number, reason: string): void => {
				if (isStale()) return;
				entryClosed = true;
				if (registered && sockets.get(wsId) === socketEntry) {
					sockets.delete(wsId);
				}
				const numericCode = typeof code === 'number' ? code : 1005;
				sendWsEvent({
					type: 'close',
					wsId,
					code: numericCode,
					reason: typeof reason === 'string' ? reason : '',
					wasClean: numericCode !== 1006 && numericCode !== 1005,
				});
			};
			const onerror = (_error: string): void => {
				if (isStale()) return;
				sendWsEvent({ type: 'error', wsId });
			};

			if (!wsUrl) {
				onerror('Invalid WebSocket URL');
				onclose(1006, 'Invalid WebSocket URL');
				return;
			}

			const openNormalWebSocket = (): AdoptWsHandoffResult | null => {
				if (this.connectWebSocket) {
					const pageOrigin = originOverride ?? this.originValue;
					const reqHeaders: [string, string][] = [];
					if (pageOrigin && pageOrigin !== 'null') {
						reqHeaders.push(['origin', pageOrigin]);
					}
					try {
						const [send, close] = this.connectWebSocket(
							wsUrl,
							protocols,
							reqHeaders,
							onopen,
							onmessage,
							onclose,
							onerror,
						);
						const entry: AdoptWsHandoffResult = { send, close };
						if (!entryClosed) {
							socketEntry = entry;
							registered = true;
							sockets.set(wsId, entry);
						}
						return entry;
					} catch (err) {
						const msg =
							err instanceof Error
								? err.message
								: String(err ?? 'WebSocket connect failed');
						onerror(msg);
						onclose(1006, msg);
						return null;
					}
				}

				if (typeof globalThis.WebSocket !== 'function') {
					onerror('WebSocket is not available');
					onclose(1006, 'WebSocket unavailable');
					return null;
				}
				try {
					const ws =
						protocols.length > 0
							? new globalThis.WebSocket(wsUrl, protocols)
							: new globalThis.WebSocket(wsUrl);
					ws.binaryType = 'arraybuffer';
					ws.onopen = () => onopen(ws.protocol, ws.extensions);
					ws.onmessage = (ev) =>
						onmessage(ev.data as string | ArrayBuffer | Blob | Uint8Array);
					ws.onerror = () => onerror('WebSocket error');
					ws.onclose = (ev) => onclose(ev.code, ev.reason);
					const entry: AdoptWsHandoffResult = {
						send: (data) => {
							if (ws.readyState === 1) {
								ws.send(data as string | ArrayBuffer);
							}
						},
						close: (code, reason) => {
							try {
								if (code !== undefined) ws.close(code, reason);
								else ws.close();
							} catch {
								// Ignore close errors.
							}
						},
					};
					if (!entryClosed) {
						socketEntry = entry;
						registered = true;
						sockets.set(wsId, entry);
					}
					return entry;
				} catch (err) {
					const msg =
						err instanceof Error
							? err.message
							: String(err ?? 'WebSocket error');
					onerror(msg);
					onclose(1006, msg);
					return null;
				}
			};

			const handoff = this.openTcpStream ? this.consumeWsHandoff(wsUrl) : null;
			if (handoff && this.openTcpStream) {
				const adopted = adoptWsHandoff(
					handoff,
					this.openTcpStream,
					onopen,
					onmessage,
					onclose,
					openNormalWebSocket,
				);
				if (!registered && !entryClosed) {
					socketEntry = adopted;
					registered = true;
					sockets.set(wsId, adopted);
				}
				return;
			}

			openNormalWebSocket();
			return;
		}

		if (op === 'ws_send') {
			const entry = sockets.get(wsId);
			if (!entry) return;
			try {
				entry.send(
					payload.data as
						string | ArrayBuffer | ArrayBufferView | Uint8Array | Blob,
				);
			} catch {
				// Ignore send errors on closing sockets.
			}
			return;
		}

		if (op === 'ws_close') {
			const entry = sockets.get(wsId);
			if (!entry) return;
			const code = typeof payload.code === 'number' ? payload.code : undefined;
			const reason =
				typeof payload.reason === 'string' ? payload.reason : undefined;
			try {
				entry.close(code, reason);
			} catch {
				// Ignore close errors.
			}
		}
	}

	private buildSiblingFramesSnapshot(extra?: {
		nodeId: number;
		name: string;
		origin: string;
	}): Array<{ nodeId: number; name: string; origin: string }> {
		const list: Array<{ nodeId: number; name: string; origin: string }> = [];
		for (const child of this.children.values()) {
			if (extra && child.nodeId === extra.nodeId) continue;
			list.push({
				nodeId: child.nodeId,
				name: child.name,
				origin: child.origin,
			});
		}
		if (extra) list.push(extra);
		return list;
	}

	private broadcastSiblingFramesUpdate(): void {
		const snapshot = this.buildSiblingFramesSnapshot();
		for (const [childId, sender] of this.childSenders.entries()) {
			const rec = this.children.get(childId);
			if (!rec) continue;
			sender(WIRE_OP.CUSTOM, {
				kind: 'SIBLING_FRAMES_UPDATE',
				type: 'SIBLING_FRAMES_UPDATE',
				tabId: rec.tabId,
				siblingFrames: snapshot,
			});
		}
	}

	private isBlankChildFrame(src: string, srcdoc: string): boolean {
		if (srcdoc) {
			let blank = true;
			for (let k = 0; k < srcdoc.length; k++) {
				const c = srcdoc.charCodeAt(k);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 12 ||
					c === 11
				) {
					continue;
				}
				blank = c >= 128 ? srcdoc.trim().length === 0 : false;
				break;
			}
			if (!blank) return false;
		}
		const trimmed = src.trim();
		const tLen = trimmed.length;
		if (!tLen) return true;
		if (tLen !== 11 && tLen !== 12) return false;
		if (trimmed === 'about:blank' || trimmed === 'about:srcdoc') return true;
		const lower = trimmed.toLowerCase();
		return lower === 'about:blank' || lower === 'about:srcdoc';
	}

	private mountVirtualizedChild(
		nodeId: number,
		src: string,
		srcdoc: string,
		name = '',
	): void {
		if (this.children.has(nodeId)) {
			try {
				this.children.get(nodeId)!.dispose();
			} catch {
				// Ignore old child dispose failure before replacing it.
			}
			this.children.delete(nodeId);
		}
		const childTabId = `${this.tabId}:child:${nodeId}`;
		let resolvedSrc = src.trim();
		if (resolvedSrc && !hasKnownNavScheme(resolvedSrc)) {
			try {
				resolvedSrc = new URL(resolvedSrc, this.urlValue).href;
			} catch {
				// Leave as-is if parent URL is not a valid base.
			}
		}
		const childUrl = resolvedSrc || (srcdoc ? 'about:srcdoc' : 'about:blank');
		const childOrigin =
			childUrl === 'about:srcdoc' || childUrl === 'about:blank'
				? this.originValue
				: originOf(childUrl);

		// Mount a nested closed ShadowRoot viewport directly inside the parent
		// ShadowRoot (zero real <iframe> elements!).
		let childRuntimeRef: VdomWorkerRuntime | null = null;
		let childHandleRef: WorkerTabHandle | null = null;
		const childSockets = new Map<number, ShadowWebSocketEntry>();
		const sendToChild = (opcode: WireOpcode, payload: unknown): void => {
			const buf = encodeWireFrame(opcode, payload);
			this.stats.framesSent += 1;
			this.stats.wireBytesSent += buf.byteLength;
			if (childRuntimeRef) {
				childRuntimeRef.handleMessage(buf);
			} else if (childHandleRef) {
				if (this.pool.getSlotTabCount(childTabId) > 1) {
					childHandleRef.postMessage({ __stompTabId: childTabId, data: buf }, [
						buf,
					]);
				} else {
					childHandleRef.postMessage(buf, [buf]);
				}
			}
		};
		const sendWsEventToChild = (ev: Record<string, unknown>): void => {
			if (this.disposed) return;
			sendToChild(WIRE_OP.WS_EVENT, ev);
		};

		const isBlankOrSrcdocChild =
			!childUrl ||
			childUrl === 'about:blank' ||
			childUrl === 'about:srcdoc' ||
			Boolean(srcdoc);
		const useRemoteChild = Boolean(
			this.remoteChildPool &&
			this.remoteWorkerUrl &&
			!isBlankOrSrcdocChild &&
			this.children.size < 6,
		);
		const isRemoteChild =
			useRemoteChild ||
			(Boolean(this.remoteWorkerUrl) && !this.migratedToBrowser);

		const childViewport = this.viewport.mountChildViewport(nodeId, {
			instanceId: childTabId,
			baseUrl: childUrl,
			hostDocument: this.hostDocument,
			resolveUrl: this.resolveUrl,
			loadAssetBlobUrl:
				this.fetchBinaryResource || this.edgeBundleClient
					? (absUrl, highPriority) =>
							this.loadAssetBlobUrl(absUrl, highPriority)
					: undefined,
			namespaceCustomProps: this.namespaceCustomProps,
			scopeViewportUnits: this.scopeViewportUnits,
			colorScheme: this.hostEnv.colorScheme,
			reducedMotion: this.hostEnv.reducedMotion,
			forcedColors: this.hostEnv.forcedColors,
			prefersContrast: this.hostEnv.prefersContrast,
			prefersReducedTransparency: this.hostEnv.prefersReducedTransparency,
			invertedColors: this.hostEnv.invertedColors,
			colorGamut: this.hostEnv.colorGamut,
			hover: this.hostEnv.hover,
			anyHover: this.hostEnv.anyHover,
			pointer: this.hostEnv.pointer,
			anyPointer: this.hostEnv.anyPointer,
			transparentCanvas: true,
			onEvent: (ev) => {
				if (this.disposed) return;
				sendToChild(WIRE_OP.EVENT, ev);
			},
			onLayoutSync: (entries) => {
				if (this.disposed || entries.length === 0) return;
				sendToChild(WIRE_OP.LAYOUT_SYNC, { entries });
			},
			onMediaEvent: (ev) => {
				if (this.disposed) return;
				sendToChild(WIRE_OP.MEDIA_EVENT, ev);
			},
			onImageLoadState: (state) => {
				if (this.disposed) return;
				sendToChild(WIRE_OP.CUSTOM, {
					kind: 'IMAGE_LOAD_STATE',
					type: 'IMAGE_LOAD_STATE',
					tabId: childTabId,
					...state,
				});
			},
			onCanvasTransfer: isRemoteChild
				? undefined
				: (childNodeId, offscreen) => {
						if (this.disposed) return;
						if (childRuntimeRef) {
							childRuntimeRef.handleMessage({
								opcode: WIRE_OP.CANVAS_TRANSFER,
								nodeId: childNodeId,
								offscreen,
							});
						} else if (childHandleRef) {
							const msg = {
								opcode: WIRE_OP.CANVAS_TRANSFER,
								tabId: childTabId,
								nodeId: childNodeId,
								offscreen,
							};
							if (this.pool.getSlotTabCount(childTabId) > 1) {
								childHandleRef.postMessage(
									{ __stompTabId: childTabId, data: msg },
									[offscreen],
								);
							} else {
								childHandleRef.postMessage(msg, [offscreen]);
							}
						}
					},
		});
		if (!childViewport) {
			this.pendingChildren.set(nodeId, { src, srcdoc, name });
			return;
		}

		const childSiteKey = extractSchemefulSite(childUrl);
		const shareAdParentWorker = this.isolationValue === 'ad';
		const childPool = useRemoteChild ? this.remoteChildPool! : this.pool;
		let childHandle:
			| ReturnType<typeof childPool.acquire>
			| ReturnType<typeof childPool.spawnChildFrame>;
		if (useRemoteChild) {
			childHandle = childPool.acquire(childTabId, childSiteKey, {
				isolation: this.isolationValue,
				dedicated: true,
				origin: childOrigin,
			});
		} else {
			const spawnOpts: Parameters<typeof childPool.spawnChildFrame>[3] = {
				isolation: this.isolationValue,
				dedicated: shareAdParentWorker ? false : this.dedicatedValue,
				siteKey: childSiteKey,
			};
			if (this.useRealWorker && !shareAdParentWorker) {
				spawnOpts.sameOriginShare = false;
			}
			if (shareAdParentWorker) spawnOpts.shareParentWorker = true;
			childHandle = childPool.spawnChildFrame(
				this.tabId,
				childTabId,
				childOrigin,
				spawnOpts,
			);
		}
		childHandleRef = childHandle;
		const childWorker =
			useRemoteChild || this.useRealWorker
				? childPool.getWorker(childTabId)
				: null;
		const isRemoteChildWorker = childWorker instanceof RemoteWorkerClient;
		const childDialogBuffer =
			!isRemoteChildWorker && this.useRealWorker && childWorker
				? allocateDialogBuffer()
				: null;
		const childSyncLayoutBuffer =
			!isRemoteChildWorker && this.useRealWorker && childWorker
				? allocateLayoutBuffer()
				: null;
		let childMigrated = false;
		let localChildWorkerRef: PoolWorkerLike | null = null;
		let activeRemoteHandle: WorkerTabHandle | null = isRemoteChildWorker
			? childHandle
			: null;
		let removeLocalChildListener: (() => void) | null = null;
		let removeReturnListener: (() => void) | null = null;

		const handleChildOutbound = (msg: unknown): void => {
			if (this.disposed) {
				if (msg && typeof msg === 'object' && 'bitmap' in msg) {
					closeBitmapSafe((msg as { bitmap?: unknown }).bitmap);
				}
				return;
			}
			if (!isWireFrame(msg)) {
				if (msg && typeof msg === 'object') {
					const rawObj = msg as Record<string, unknown>;
					if (rawObj.opcode === WIRE_OP.CANVAS_FRAME) {
						if (
							typeof rawObj.tabId === 'string' &&
							rawObj.tabId &&
							rawObj.tabId !== childTabId
						) {
							closeBitmapSafe(rawObj.bitmap);
							return;
						}
						const targetNodeId = Number(rawObj.nodeId);
						this.stats.framesReceived += 1;
						if (rawObj.bitmap) {
							if (this.disposed || !this.children.has(nodeId)) {
								closeBitmapSafe(rawObj.bitmap);
								return;
							}
							(
								childViewport as unknown as {
									applyCanvasBitmap?: (
										nodeId: number,
										bitmap: ImageBitmap,
									) => void;
								}
							).applyCanvasBitmap?.(targetNodeId, rawObj.bitmap as ImageBitmap);
						}
						return;
					}
					if (rawObj.opcode === WIRE_OP.WS_CMD) {
						const wsPayload = rawObj;
						if (
							typeof wsPayload.tabId === 'string' &&
							wsPayload.tabId &&
							wsPayload.tabId !== childTabId
						) {
							return;
						}
						const rawBin = wsPayload.data;
						const byteLen =
							rawBin instanceof ArrayBuffer
								? rawBin.byteLength
								: ArrayBuffer.isView(rawBin)
									? rawBin.byteLength
									: 0;
						this.stats.framesReceived += 1;
						this.stats.wireBytesReceived += byteLen;
						this.handleWsCommand(
							wsPayload,
							childSockets,
							sendWsEventToChild,
							childOrigin,
						);
					}
				}
				return;
			}
			const decoded = decodeWireFrame<Record<string, unknown>>(msg);
			if (
				decoded.payload &&
				typeof decoded.payload === 'object' &&
				typeof decoded.payload.tabId === 'string' &&
				decoded.payload.tabId &&
				decoded.payload.tabId !== childTabId
			) {
				return;
			}
			this.stats.framesReceived += 1;
			this.stats.wireBytesReceived += decoded.wireBytes;
			if (
				decoded.opcode === WIRE_OP.MUTATIONS &&
				decoded.payload instanceof Uint8Array &&
				decoded.payload.byteLength > 0
			) {
				childViewport.enqueueTransferable(decoded.payload);
			} else if (
				decoded.opcode === WIRE_OP.NAVIGATE &&
				decoded.payload &&
				typeof decoded.payload === 'object'
			) {
				const navUrl =
					typeof decoded.payload.url === 'string' ? decoded.payload.url : '';
				const method =
					typeof decoded.payload.method === 'string'
						? decoded.payload.method
						: 'GET';
				const body =
					typeof decoded.payload.body === 'string'
						? decoded.payload.body
						: undefined;
				const contentType =
					typeof decoded.payload.contentType === 'string'
						? decoded.payload.contentType
						: undefined;
				const target =
					typeof decoded.payload.target === 'string'
						? decoded.payload.target
						: undefined;
				const targetLower = target ? target.toLowerCase() : '';
				if (isJavascriptUrl(navUrl)) {
					// Never leak javascript: URLs into host or child navigation.
				} else if (navUrl && targetLower === '_blank' && this.onOpen) {
					this.onOpen({
						url: navUrl,
						target: '_blank',
						features: '',
						noopener: true,
						noreferrer: false,
					});
				} else if (
					navUrl &&
					(targetLower === '_top' || targetLower === '_parent')
				) {
					if (this.onNavigate) {
						this.onNavigate(navUrl, {
							method,
							body,
							contentType,
							target,
							tabId: this.tabId,
						});
					} else if (this.fetchHtml) {
						const effectiveContentType =
							contentType ??
							(isPostMethod(method) && body !== undefined
								? 'application/x-www-form-urlencoded'
								: undefined);
						const headers = effectiveContentType
							? { 'content-type': effectiveContentType }
							: undefined;
						void this.navigate(navUrl, {
							method,
							body,
							headers,
						}).catch((err) => {
							this.onError?.(
								err instanceof Error ? err : new Error(String(err)),
							);
						});
					}
				} else if (navUrl && isRemoteChildWorker) {
					const effectiveContentType =
						contentType ??
						(isPostMethod(method) && body !== undefined
							? 'application/x-www-form-urlencoded'
							: undefined);
					const headers = effectiveContentType
						? { 'content-type': effectiveContentType }
						: undefined;
					const rec = this.children.get(nodeId);
					if (rec) {
						rec.src = navUrl;
						rec.origin = originOf(navUrl) || rec.origin;
						rec.viewport.setBaseUrl(navUrl);
					}
					sendToChild(WIRE_OP.CUSTOM, {
						kind: 'REMOTE_NAVIGATE',
						type: 'REMOTE_NAVIGATE',
						tabId: childTabId,
						url: navUrl,
						method,
						body,
						headers,
						contentType: effectiveContentType,
						childFrame: true,
						referer: this.children.get(nodeId)?.src || this.urlValue,
					});
				} else if (navUrl && this.fetchHtml) {
					const effectiveContentType =
						contentType ??
						(isPostMethod(method) && body !== undefined
							? 'application/x-www-form-urlencoded'
							: undefined);
					const headers = effectiveContentType
						? { 'content-type': effectiveContentType }
						: undefined;
					void this.fetchHtml(navUrl, {
						method,
						body,
						headers,
						childFrame: true,
					}).then((raw) => {
						if (this.disposed || !this.children.has(nodeId)) return;
						const html =
							typeof raw === 'string' ? raw : String(raw?.html ?? '');
						const finalUrl =
							typeof raw === 'object' &&
							raw &&
							typeof raw.url === 'string' &&
							raw.url
								? raw.url
								: navUrl;
						const cookies =
							typeof raw === 'object' && raw && typeof raw.cookies === 'string'
								? raw.cookies
								: undefined;
						const rec = this.children.get(nodeId);
						if (rec) rec.src = finalUrl;
						const childLoadMsg: Record<string, unknown> = {
							tabId: childTabId,
							html,
							url: finalUrl,
						};
						if (cookies !== undefined) childLoadMsg.initialCookies = cookies;
						sendToChild(WIRE_OP.LOAD_HTML, childLoadMsg);
					});
				}
			} else if (decoded.opcode === WIRE_OP.SYNC_DIALOG) {
				const req = parseSyncDialogRequest(decoded.payload);
				if (childDialogBuffer) {
					handleSyncDialogBuffer(childDialogBuffer, req, this.onDialog);
				} else {
					invokeDialogHandler(req, this.onDialog);
				}
			} else if (decoded.opcode === WIRE_OP.SYNC_LAYOUT) {
				const targetNodeId = Number(decoded.payload?.nodeId);
				childViewport.flush();
				const metrics = Number.isFinite(targetNodeId)
					? childViewport.measureNodeLayout(targetNodeId)
					: null;
				if (childSyncLayoutBuffer) {
					handleSyncLayoutBuffer(childSyncLayoutBuffer, metrics);
				}
			} else if (
				decoded.opcode === WIRE_OP.MEDIA_CMD &&
				decoded.payload &&
				typeof decoded.payload === 'object'
			) {
				childViewport.flush();
				childViewport.handleMediaCommand(decoded.payload);
			} else if (
				decoded.opcode === WIRE_OP.CANVAS_FRAME &&
				decoded.payload &&
				typeof decoded.payload === 'object'
			) {
				const p = decoded.payload;
				const targetNodeId = Number(p.nodeId);
				if (p.bitmap) {
					if (this.disposed || !this.children.has(nodeId)) {
						closeBitmapSafe(p.bitmap);
					} else {
						(
							childViewport as unknown as {
								applyCanvasBitmap?: (
									nodeId: number,
									bitmap: ImageBitmap,
								) => void;
							}
						).applyCanvasBitmap?.(targetNodeId, p.bitmap as ImageBitmap);
					}
				} else {
					const width = Number(p.width);
					const height = Number(p.height);
					const rawPixels = p.pixels;
					const pixels =
						rawPixels instanceof Uint8Array
							? rawPixels
							: rawPixels instanceof ArrayBuffer
								? new Uint8Array(rawPixels)
								: ArrayBuffer.isView(rawPixels)
									? new Uint8Array(
											rawPixels.buffer,
											rawPixels.byteOffset,
											rawPixels.byteLength,
										)
									: null;
					if (pixels) {
						childViewport.applyCanvasFrame(targetNodeId, width, height, pixels);
					}
				}
			} else if (
				decoded.opcode === WIRE_OP.WS_CMD &&
				decoded.payload &&
				typeof decoded.payload === 'object'
			) {
				this.handleWsCommand(
					decoded.payload,
					childSockets,
					sendWsEventToChild,
					childOrigin,
				);
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				(decoded.payload?.type === 'FETCH_RESOURCE' ||
					decoded.payload?.kind === 'FETCH_RESOURCE')
			) {
				this.handleFetchResourceRequest(decoded.payload, (reply) =>
					sendToChild(WIRE_OP.CUSTOM, reply),
				);
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				(decoded.payload?.type === 'FETCH_BINARY_RESOURCE' ||
					decoded.payload?.kind === 'FETCH_BINARY_RESOURCE')
			) {
				this.handleFetchBinaryResourceRequest(decoded.payload, (reply) =>
					sendToChild(WIRE_OP.CUSTOM, reply),
				);
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				(decoded.payload?.type === 'FETCH_STREAM_ABORT' ||
					decoded.payload?.kind === 'FETCH_STREAM_ABORT')
			) {
				const abortReqId = Number(decoded.payload.requestId);
				const ctrl = this.activeStreamFetchAborts.get(abortReqId);
				if (ctrl) {
					this.activeStreamFetchAborts.delete(abortReqId);
					try {
						ctrl.abort();
					} catch {
						// Ignore abort errors.
					}
				}
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				isWidgetBridgeEnvelope(decoded.payload)
			) {
				const env = decoded.payload;
				if (!this.loadedChildNodeIds.has(nodeId)) {
					this.loadedChildNodeIds.add(nodeId);
					const queuedOnPost = this.pendingChildWidgetMessages.get(nodeId);
					if (queuedOnPost && queuedOnPost.length > 0) {
						this.pendingChildWidgetMessages.delete(nodeId);
						for (const msg of queuedOnPost) {
							sendToChild(WIRE_OP.CUSTOM, { ...msg, tabId: childTabId });
						}
					}
				}
				if (env.direction === 'sibling-to-sibling') {
					let targetRec: ShadowFrameChildRecord | undefined;
					if (typeof env.targetNodeId === 'number' && env.targetNodeId > 0) {
						targetRec = this.children.get(env.targetNodeId);
					}
					if (
						!targetRec &&
						typeof env.targetFrameName === 'string' &&
						env.targetFrameName
					) {
						for (const rec of this.children.values()) {
							if (rec.name === env.targetFrameName) {
								targetRec = rec;
								break;
							}
						}
					}
					if (targetRec) {
						const targetSender = this.childSenders.get(targetRec.nodeId);
						const isFrameInit =
							env.kind === WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE;
						const hasQueued =
							(this.pendingChildWidgetMessages.get(targetRec.nodeId)?.length ??
								0) > 0;
						const readyToDeliver =
							Boolean(targetSender) &&
							!hasQueued &&
							(!isFrameInit || this.loadedChildNodeIds.has(targetRec.nodeId));
						if (readyToDeliver && targetSender) {
							targetSender(WIRE_OP.CUSTOM, {
								...env,
								nodeId,
								tabId: targetRec.tabId,
							});
						} else {
							let q = this.pendingChildWidgetMessages.get(targetRec.nodeId);
							if (!q) {
								q = [];
								this.pendingChildWidgetMessages.set(targetRec.nodeId, q);
							}
							if (q.length < 64) {
								q.push({ ...env, nodeId });
							}
						}
					}
				} else {
					this.sendToWorker(WIRE_OP.CUSTOM, {
						...env,
						nodeId,
						tabId: this.tabId,
					});
				}
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				(decoded.payload?.type === 'LOAD_STATE' ||
					decoded.payload?.kind === 'LOAD_STATE') &&
				decoded.payload?.loading === false
			) {
				this.loadedChildNodeIds.add(nodeId);
				const queuedOnLoad = this.pendingChildWidgetMessages.get(nodeId);
				if (queuedOnLoad && queuedOnLoad.length > 0) {
					this.pendingChildWidgetMessages.delete(nodeId);
					for (const msg of queuedOnLoad) {
						sendToChild(WIRE_OP.CUSTOM, { ...msg, tabId: childTabId });
					}
				}
				this.sendToWorker(WIRE_OP.CUSTOM, {
					kind: 'CHILD_FRAME_LOAD',
					type: 'CHILD_FRAME_LOAD',
					tabId: this.tabId,
					nodeId,
				});
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				(decoded.payload?.kind === 'URL_CHANGE' ||
					decoded.payload?.type === 'URL_CHANGE')
			) {
				const finalUrl =
					typeof decoded.payload.url === 'string' ? decoded.payload.url : '';
				if (finalUrl) {
					const rec = this.children.get(nodeId);
					if (rec) {
						rec.src = finalUrl;
						rec.origin = originOf(finalUrl) || rec.origin;
					}
					childViewport.setBaseUrl(finalUrl);
				}
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				(decoded.payload?.kind === 'OBSERVE_LAYOUT' ||
					decoded.payload?.type === 'OBSERVE_LAYOUT')
			) {
				const obsNodeId = Number(decoded.payload.nodeId);
				if (Number.isFinite(obsNodeId) && obsNodeId > 0) {
					childViewport.observeLayout(obsNodeId);
				}
				childViewport.flush();
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				(decoded.payload?.kind === 'UNOBSERVE_LAYOUT' ||
					decoded.payload?.type === 'UNOBSERVE_LAYOUT')
			) {
				const obsNodeId = Number(decoded.payload.nodeId);
				if (Number.isFinite(obsNodeId) && obsNodeId > 0) {
					childViewport.unobserveLayout(obsNodeId);
				}
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				decoded.payload?.kind === 'FOCUS_CMD'
			) {
				childViewport.flush();
				const focusNodeId = Number(decoded.payload.nodeId);
				if (Number.isFinite(focusNodeId) && focusNodeId > 0) {
					childViewport.applyFocusCommand(
						focusNodeId,
						Boolean(decoded.payload.focused),
					);
				}
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				decoded.payload?.kind === 'VALUE_SYNC'
			) {
				const valNodeId = Number(decoded.payload.nodeId);
				if (
					Number.isFinite(valNodeId) &&
					valNodeId > 0 &&
					typeof decoded.payload.value === 'string'
				) {
					childViewport.applyValueSync(valNodeId, decoded.payload.value);
				}
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				decoded.payload?.kind === 'COOKIE_CHANGE'
			) {
				const cookie =
					typeof decoded.payload.cookie === 'string'
						? decoded.payload.cookie
						: '';
				const rawCookie =
					typeof decoded.payload.rawCookie === 'string'
						? decoded.payload.rawCookie
						: undefined;
				this.currentCookies = cookie;
				this.onCookieChange?.(cookie, rawCookie);
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				decoded.payload?.kind === 'MIGRATE_TO_BROWSER'
			) {
				if (
					isRemoteChildWorker &&
					!childMigrated &&
					!this.disposed &&
					typeof Worker === 'function' &&
					typeof this.resolvedWorkerUrl === 'string' &&
					this.resolvedWorkerUrl.length > 0
				) {
					childMigrated = true;
					removeReturnListener?.();
					removeReturnListener = null;
					if (activeRemoteHandle && activeRemoteHandle !== childHandle) {
						try {
							activeRemoteHandle.dispose();
						} catch {
							// ignore previous return handle dispose failure
						}
					}
					activeRemoteHandle = null;
					removeLocalChildListener?.();
					removeLocalChildListener = null;
					const snap =
						decoded.payload.snapshot &&
						typeof decoded.payload.snapshot === 'object'
							? (decoded.payload.snapshot as Record<string, unknown>)
							: {};
					const snapHtml = typeof snap.html === 'string' ? snap.html : '';
					const snapUrl =
						typeof snap.url === 'string' && snap.url ? snap.url : childUrl;
					const snapCookies =
						typeof snap.cookies === 'string'
							? snap.cookies
							: this.currentCookies;
					const localChildWorker = new Worker(
						this.resolvedWorkerUrl,
					) as unknown as PoolWorkerLike;
					localChildWorkerRef = localChildWorker;
					const oldChildRemote = childWorker as RemoteWorkerClient;
					try {
						oldChildRemote.terminate();
					} catch {
						// ignore old remote child termination failure
					}
					const sendLocalChild = (op: WireOpcode, payload: unknown): void => {
						try {
							const frame = encodeWireFrame(op, payload);
							localChildWorker.postMessage(frame, [frame]);
						} catch {
							// ignore closed child worker
						}
					};
					const localChildListener = (ev: PoolWorkerMessageEvent) => {
						handleChildOutbound((ev as { data?: unknown }).data);
					};
					localChildWorker.addEventListener?.('message', localChildListener);
					removeLocalChildListener = () => {
						localChildWorker.removeEventListener?.(
							'message',
							localChildListener,
						);
					};
					this.childSenders.set(nodeId, sendLocalChild);
					sendLocalChild(
						WIRE_OP.INIT,
						this.buildInitPayload(originOf(snapUrl) || childOrigin),
					);
					const localLoadMsg: Record<string, unknown> = {
						tabId: childTabId,
						html: snapHtml,
						url: snapUrl,
						initialCookies: snapCookies,
						offloadedFromRemote: true,
					};
					if (snap.state !== undefined) localLoadMsg.ssrState = snap.state;
					sendLocalChild(WIRE_OP.LOAD_HTML, localLoadMsg);
				}
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				decoded.payload?.kind === 'MIGRATE_TO_REMOTE'
			) {
				if (
					childMigrated &&
					this.remoteChildPool &&
					this.remoteWorkerUrl &&
					!this.disposed
				) {
					childMigrated = false;
					removeLocalChildListener?.();
					removeLocalChildListener = null;
					if (localChildWorkerRef) {
						try {
							localChildWorkerRef.terminate?.();
						} catch {
							// ignore local child worker terminate failure
						}
						localChildWorkerRef = null;
					}
					removeReturnListener?.();
					removeReturnListener = null;
					if (activeRemoteHandle && activeRemoteHandle !== childHandle) {
						try {
							activeRemoteHandle.dispose();
						} catch {
							// ignore previous return handle dispose failure
						}
						activeRemoteHandle = null;
					}
					const snap =
						decoded.payload.snapshot &&
						typeof decoded.payload.snapshot === 'object'
							? (decoded.payload.snapshot as Record<string, unknown>)
							: {};
					const snapUrl =
						typeof snap.url === 'string' && snap.url ? snap.url : childUrl;
					const snapCookies =
						typeof snap.cookies === 'string'
							? snap.cookies
							: this.currentCookies;
					const returnPool = this.remoteChildPool;
					const returnTabId = `${childTabId}-r-${Date.now()}`;
					const returnHandle = returnPool.acquire(returnTabId, childSiteKey, {
						isolation: this.isolationValue,
						dedicated: true,
						origin: originOf(snapUrl) || childOrigin,
					});
					activeRemoteHandle = returnHandle;
					const returnWorker = returnPool.getWorker(returnTabId);
					if (returnWorker) {
						const sendRemoteChild = (
							op: WireOpcode,
							payload: unknown,
						): void => {
							try {
								const frame = encodeWireFrame(op, payload);
								returnHandle.postMessage(frame, [frame]);
							} catch {
								// ignore closed remote child worker
							}
						};
						const returnListener = (ev: PoolWorkerMessageEvent) => {
							handleChildOutbound((ev as { data?: unknown }).data);
						};
						returnWorker.addEventListener?.('message', returnListener);
						removeReturnListener = () => {
							returnWorker.removeEventListener?.('message', returnListener);
						};
						this.childSenders.set(nodeId, sendRemoteChild);
						sendRemoteChild(
							WIRE_OP.INIT,
							this.buildInitPayload(originOf(snapUrl) || childOrigin),
						);
						const navPayload: Record<string, unknown> = {
							kind: 'REMOTE_NAVIGATE',
							type: 'REMOTE_NAVIGATE',
							tabId: returnTabId,
							url: snapUrl,
							childFrame: true,
							initialCookies: snapCookies,
						};
						if (this.urlValue && this.urlValue !== 'about:blank') {
							navPayload.referer = this.urlValue;
						}
						sendRemoteChild(WIRE_OP.CUSTOM, navPayload);
					}
				}
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				decoded.payload?.kind === 'LOCAL_STORAGE_CHANGE'
			) {
				const lsOrigin =
					typeof decoded.payload.origin === 'string' && decoded.payload.origin
						? decoded.payload.origin
						: this.originValue;
				const lsKey =
					typeof decoded.payload.key === 'string' ? decoded.payload.key : null;
				const lsVal =
					typeof decoded.payload.value === 'string'
						? decoded.payload.value
						: null;
				if (lsOrigin && lsOrigin !== 'null') {
					this.recordLocalStorageEntry(lsOrigin, lsKey, lsVal);
					this.onLocalStorageChange?.(lsOrigin, lsKey, lsVal);
				}
			} else if (
				decoded.opcode === WIRE_OP.CUSTOM &&
				decoded.payload?.kind === 'WINDOW_OPEN'
			) {
				const openUrl =
					typeof decoded.payload.url === 'string'
						? decoded.payload.url
						: 'about:blank';
				if (!isJavascriptUrl(openUrl)) {
					this.onOpen?.({
						url: openUrl,
						target:
							typeof decoded.payload.target === 'string'
								? decoded.payload.target
								: '_blank',
						features:
							typeof decoded.payload.features === 'string'
								? decoded.payload.features
								: '',
						noopener: Boolean(decoded.payload.noopener),
						noreferrer: Boolean(decoded.payload.noreferrer),
					});
				}
			} else if (decoded.opcode === WIRE_OP.ERROR) {
				const errMsg =
					typeof decoded.payload?.message === 'string'
						? decoded.payload.message
						: 'VdomWorkerRuntime error';
				this.onError?.(new Error(errMsg));
			}
		};

		let childRuntime: VdomWorkerRuntime | null = null;
		let childWorkerReady = isRemoteChildWorker;
		let removeChildListener: (() => void) | null = null;
		if (this.useRealWorker && childWorker) {
			const childListener = (ev: PoolWorkerMessageEvent) => {
				const raw = ev.data;
				if (raw && typeof raw === 'object' && '__stompTabId' in raw) {
					const env = raw as { __stompTabId: unknown; data: unknown };
					if (env.__stompTabId !== childTabId) return;
					childWorkerReady = true;
					handleChildOutbound(env.data);
					return;
				}
				if (!childWorkerReady) {
					if (isWireFrame(raw)) {
						try {
							const peek = decodeWireFrame<Record<string, unknown>>(raw);
							if (
								peek.opcode === WIRE_OP.READY &&
								peek.payload?.tabId === childTabId
							) {
								childWorkerReady = true;
							} else if (
								typeof peek.payload?.tabId === 'string' &&
								peek.payload.tabId !== childTabId
							) {
								return;
							} else if (peek.opcode !== WIRE_OP.READY) {
								return;
							}
						} catch {
							return;
						}
					} else if (
						raw &&
						typeof raw === 'object' &&
						typeof (raw as Record<string, unknown>).tabId === 'string' &&
						(raw as Record<string, unknown>).tabId !== childTabId
					) {
						return;
					}
				}
				handleChildOutbound(raw);
			};
			if (typeof childWorker.addEventListener === 'function') {
				childWorker.addEventListener('message', childListener);
				removeChildListener = () => {
					childWorker.removeEventListener?.('message', childListener);
				};
			} else if (typeof childWorker.onMessage === 'function') {
				removeChildListener = childWorker.onMessage(childListener);
			}
			const initialSiblings = this.buildSiblingFramesSnapshot({
				nodeId,
				name,
				origin: childOrigin,
			});
			if (childSyncLayoutBuffer) {
				childViewport.setSyncLayoutActive(true);
			}
			if (!isRemoteChildWorker) {
				sendWasmModulesToWorker(childHandle, childTabId, this.workerScope);
			}
			sendToChild(WIRE_OP.INIT, {
				...this.buildInitPayload(childOrigin, childTabId, childUrl, false),
				isChildFrame: true,
				parentOrigin: this.originValue,
				childFrameNodeId: nodeId,
				windowName: name,
				referrer: this.urlValue,
				ancestorOrigins: this.originValue ? [this.originValue] : [],
				siblingFrames: initialSiblings,
			});
			if (childDialogBuffer) {
				childHandle.postMessage({
					type: 'SYNC_DIALOG_INIT',
					tabId: childTabId,
					dialogBuffer: childDialogBuffer,
				});
			}
			if (childSyncLayoutBuffer) {
				childHandle.postMessage({
					type: 'SYNC_LAYOUT_INIT',
					tabId: childTabId,
					syncLayoutBuffer: childSyncLayoutBuffer,
				});
			}
		} else {
			childRuntime = new VdomWorkerRuntime(handleChildOutbound, {
				fetchResource: this.resolveResourceLoader(),
				fetchBinaryResource: this.resolveBinaryResourceLoader(),
				onSyncDialog: this.onDialog,
			});
			childRuntimeRef = childRuntime;
			const initialSiblings = this.buildSiblingFramesSnapshot({
				nodeId,
				name,
				origin: childOrigin,
			});
			sendToChild(WIRE_OP.INIT, {
				...this.buildInitPayload(childOrigin, childTabId, childUrl, false),
				isChildFrame: true,
				parentOrigin: this.originValue,
				childFrameNodeId: nodeId,
				windowName: name,
				referrer: this.urlValue,
				ancestorOrigins: this.originValue ? [this.originValue] : [],
				siblingFrames: initialSiblings,
			});
		}

		this.childSenders.set(nodeId, sendToChild);

		const record: ShadowFrameChildRecord = {
			nodeId,
			tabId: childTabId,
			origin: childOrigin,
			src: childUrl,
			name,
			viewport: childViewport,
			runtime: childRuntime,
			handle: childHandle,
			dispose: () => {
				this.childSenders.delete(nodeId);
				this.pendingChildWidgetMessages.delete(nodeId);
				this.loadedChildNodeIds.delete(nodeId);
				for (const ws of childSockets.values()) {
					try {
						ws.close(1001, 'dispose');
					} catch {
						// Ignore socket close errors during dispose.
					}
				}
				childSockets.clear();
				if (childRuntime) {
					childRuntime.dispose();
				} else {
					sendToChild(WIRE_OP.DISPOSE, { tabId: childTabId });
				}
				removeReturnListener?.();
				removeReturnListener = null;
				removeLocalChildListener?.();
				removeLocalChildListener = null;
				if (localChildWorkerRef) {
					try {
						localChildWorkerRef.terminate?.();
					} catch {
						// ignore local child worker terminate failure
					}
					localChildWorkerRef = null;
				}
				if (activeRemoteHandle && activeRemoteHandle !== childHandle) {
					try {
						activeRemoteHandle.dispose();
					} catch {
						// ignore return handle dispose failure
					}
				}
				activeRemoteHandle = null;
				removeChildListener?.();
				removeChildListener = null;
				try {
					childHandle.dispose();
				} catch {
					// Ignore child handle dispose failure so viewport unmounts.
				}
				this.viewport.unmountChildViewport(nodeId);
			},
		};
		this.children.set(nodeId, record);
		this.broadcastSiblingFramesUpdate();
		this.onChildFrame?.(record);

		this.loadVirtualizedChildContent(
			nodeId,
			src,
			srcdoc,
			childUrl,
			(html, targetUrl) => {
				sendToChild(WIRE_OP.LOAD_HTML, {
					tabId: childTabId,
					html,
					url: targetUrl,
				});
				if (this.loadedChildNodeIds.has(nodeId)) {
					const queued = this.pendingChildWidgetMessages.get(nodeId);
					if (queued && queued.length > 0) {
						this.pendingChildWidgetMessages.delete(nodeId);
						for (const msg of queued) {
							sendToChild(WIRE_OP.CUSTOM, { ...msg, tabId: childTabId });
						}
					}
				}
			},
			isRemoteChildWorker
				? (targetUrl) => {
						sendToChild(WIRE_OP.CUSTOM, {
							kind: 'REMOTE_NAVIGATE',
							type: 'REMOTE_NAVIGATE',
							tabId: childTabId,
							url: targetUrl,
							childFrame: true,
							referer: this.urlValue,
						});
					}
				: undefined,
		);
	}

	private loadVirtualizedChildContent(
		nodeId: number,
		src: string,
		srcdoc: string,
		childUrl: string,
		sendLoad: (html: string, targetUrl: string) => void,
		sendRemoteNavigate?: (targetUrl: string) => void,
	): void {
		if (srcdoc) {
			sendLoad(
				srcdoc,
				childUrl && childUrl !== 'about:srcdoc' && childUrl !== 'about:blank'
					? childUrl
					: this.urlValue || 'about:srcdoc',
			);
			return;
		}
		let trimmed = src.trim();
		if (trimmed && !hasKnownNavScheme(trimmed)) {
			try {
				trimmed = new URL(trimmed, this.urlValue).href;
			} catch {
				// Leave as-is if parent URL is not a valid base.
			}
		}
		if (
			!trimmed ||
			trimmed === 'about:blank' ||
			trimmed === 'about:srcdoc' ||
			isAboutUrl(trimmed)
		) {
			sendLoad(
				'<!doctype html><html><head></head><body></body></html>',
				trimmed === 'about:srcdoc' ? 'about:srcdoc' : 'about:blank',
			);
			return;
		}
		if (isHttpUrl(trimmed) && sendRemoteNavigate) {
			const rec = this.children.get(nodeId);
			if (rec) {
				rec.src = trimmed;
				rec.origin = originOf(trimmed) || rec.origin;
				rec.viewport.setBaseUrl(trimmed);
			}
			sendRemoteNavigate(trimmed);
			return;
		}
		if (isHttpUrl(trimmed) && this.fetchHtml) {
			void this.fetchHtml(trimmed, { childFrame: true })
				.then((raw) => {
					if (this.disposed || !this.children.has(nodeId)) return;
					const html = typeof raw === 'string' ? raw : String(raw?.html ?? '');
					const rawUrl =
						typeof raw === 'object' &&
						raw &&
						typeof raw.url === 'string' &&
						raw.url
							? raw.url
							: trimmed;
					const finalUrl = preserveUrlFragment(trimmed, rawUrl);
					const rec = this.children.get(nodeId);
					if (rec) rec.src = finalUrl;
					sendLoad(html, finalUrl);
				})
				.catch(() => {});
		}
	}
}

/**
 * Creates a ShadowRoot-first virtualized viewport (`renderMode: 'shadow'`).
 */
export function createShadowFrame(
	container: HostElementLike,
	options?: ShadowFrameOptions,
): ShadowFrame {
	return new ShadowFrame(container, options);
}
