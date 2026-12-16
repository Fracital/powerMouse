// Default ShadowRoot-first rendering container (`renderMode: 'shadow'`).
//
// Replaces real `<iframe>` elements with closed ShadowRoot viewports backed by
// threaded VDOM workers (`VdomWorkerRuntime` + `WorkerPool`), streaming DOM
// mutations and events over Stomp's binary LZ4-block-compressed `WireProtocol`
// (zero JSON serialization) and mounting virtualized child `<iframe>` elements
// recursively as nested closed ShadowRoot child viewports.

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
	type MeasuredNodeLayout,
} from './ViewportHost';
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
	type WireOpcode,
} from './WireProtocol';
import type {
	WorkerBinaryFetchFn,
	WorkerBinaryFetchResult,
	WorkerDialogHandler,
	WorkerDialogRequest,
	WorkerOpenRequest,
} from './WorkerDomBridge';
import {
	WorkerPool,
	type MessagePortLike,
	type PoolWorkerLike,
	type PoolWorkerMessageEvent,
	type WorkerTabHandle,
} from './WorkerPool';

export type {
	WorkerDialogHandler as SyncDialogHandler,
	WorkerDialogRequest as SyncDialogRequest,
};

export type RenderMode = 'shadow' | 'iframe';

/** Closed ShadowRoot backed by a Web Worker is the default mode for normal Stomp browsing frames. */
export const DEFAULT_RENDER_MODE: RenderMode = 'shadow';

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
	/** Optional URL of the compiled `vdomWorker.js` bundle for real Web Workers. */
	workerUrl?: string;
	/** Force in-process VdomWorkerRuntime instead of spawning a Web Worker. */
	inProcess?: boolean;
	/** Custom document implementation for headless/Node hosts. */
	hostDocument?: HostDocumentLike;
	/** URL resolver passed into ViewportHost / ScopedCSS. */
	resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	/** Optional HTML loader for `navigate(url, init)` and virtualized `<iframe src="...">`. */
	fetchHtml?: (url: string, init?: ShadowNavigateInit) => Promise<string>;
	/** Optional subresource loader for external `<script src>`, `<link rel="stylesheet">`, and guest `fetch()`. */
	fetchResource?: VdomResourceLoader;
	/** Optional binary subresource loader preserving raw bytes, status, and headers for guest `fetch()`. */
	fetchBinaryResource?: WorkerBinaryFetchFn;
	/** Optional WebSocket connector used by guest `new WebSocket(...)` inside the virtual realm. */
	connectWebSocket?: ShadowWebSocketConnector;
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
	/** Called when the guest invokes `window.open(url, target, features)`. */
	onOpen?: (req: WorkerOpenRequest) => void;
	/** Called when `document.title` or `<title>` changes. */
	onTitleChange?: (title: string) => void;
	/** Called when the active page URL changes (navigation or History API). */
	onUrlChange?: (url: string) => void;
	/** Called when navigation or document loading begins/finishes. */
	onLoadStateChange?: (loading: boolean) => void;
	/** Called when `document.cookie` is mutated inside the virtual realm. */
	onCookieChange?: (cookie: string) => void;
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
}

let shadowFrameSeq = 0;

function nextShadowTabId(): string {
	shadowFrameSeq += 1;
	return `stomp-shadow-${shadowFrameSeq}`;
}

function originOf(url: string): string {
	try {
		const parsed = new URL(url);
		return parsed.origin === 'null' ? 'null' : parsed.origin;
	} catch {
		return 'null';
	}
}

const dialogEncoder = new TextEncoder();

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
			const encoded = dialogEncoder.encode(JSON.stringify(metrics));
			if (encoded.byteLength <= payload.byteLength) {
				payload.set(encoded, 0);
				len = encoded.byteLength;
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
			const encoded = dialogEncoder.encode(String(rawResult));
			resultLen = Math.min(encoded.byteLength, payload.byteLength);
			payload.set(encoded.subarray(0, resultLen), 0);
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

	get renderMode(): RenderMode {
		return 'shadow';
	}

	private urlValue: string;
	private originValue: string;
	private titleValue = '';
	private loadingValue = false;
	private currentCookies: string;
	private historyEntries: string[] = [];
	private historyIndex = -1;
	private readonly pool: WorkerPool;
	private readonly ownsPool: boolean;
	private readonly handle: WorkerTabHandle;
	private readonly worker: PoolWorkerLike | null;
	private readonly useRealWorker: boolean;
	private readonly dialogBuffer: SharedArrayBuffer | null;
	private readonly syncLayoutBuffer: SharedArrayBuffer | null;
	private readonly inProcessRuntime: VdomWorkerRuntime | null;
	private readonly fetchHtml?: (
		url: string,
		init?: ShadowNavigateInit,
	) => Promise<string>;
	private readonly fetchResource?: VdomResourceLoader;
	private readonly fetchBinaryResource?: WorkerBinaryFetchFn;
	private readonly connectWebSocket?: ShadowWebSocketConnector;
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
	private readonly onOpen?: (req: WorkerOpenRequest) => void;
	private readonly onTitleChange?: (title: string) => void;
	private readonly onUrlChange?: (url: string) => void;
	private readonly onLoadStateChange?: (loading: boolean) => void;
	private readonly onCookieChange?: (cookie: string) => void;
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
	private readonly namespaceCustomProps: boolean;
	private readonly scopeViewportUnits: boolean;

	private readonly children = new Map<number, ShadowFrameChildRecord>();
	private readonly pendingChildren = new Map<
		number,
		{ src: string; srcdoc: string }
	>();
	private readonly pendingEvals = new Map<number, PendingEval>();
	private readonly webSockets = new Map<number, ShadowWebSocketEntry>();
	private seqCounter = 1;
	private disposed = false;
	private readonly stats: ShadowFrameWireStats = {
		framesSent: 0,
		framesReceived: 0,
		wireBytesSent: 0,
		wireBytesReceived: 0,
	};

	constructor(container: HostElementLike, options: ShadowFrameOptions = {}) {
		this.tabId = options.tabId ?? nextShadowTabId();
		this.container = container;
		this.urlValue = options.url ?? 'about:blank';
		this.originValue = originOf(this.urlValue);
		this.currentCookies = options.initialCookies ?? '';
		if (options.url && options.url !== 'about:blank') {
			this.historyEntries.push(options.url);
			this.historyIndex = 0;
		}
		this.fetchHtml = options.fetchHtml;
		this.fetchResource = options.fetchResource;
		this.fetchBinaryResource = options.fetchBinaryResource;
		this.connectWebSocket = options.connectWebSocket;
		this.onNavigate = options.onNavigate;
		this.onOpen = options.onOpen;
		this.onTitleChange = options.onTitleChange;
		this.onUrlChange = options.onUrlChange;
		this.onLoadStateChange = options.onLoadStateChange;
		this.onCookieChange = options.onCookieChange;
		this.onAdSlot = options.onAdSlot;
		this.onWillNavigate = options.onWillNavigate;
		this.onDisposeCb = options.onDispose;
		this.resolveUrl = options.resolveUrl;
		this.hostDocument = options.hostDocument;
		this.onError = options.onError;
		this.onDialog = options.onDialog;
		this.onChildFrame = options.onChildFrame;
		this.namespaceCustomProps = options.namespaceCustomProps ?? true;
		this.scopeViewportUnits = options.scopeViewportUnits ?? true;

		this.viewport = new ViewportHost(container, {
			instanceId: this.tabId,
			baseUrl: this.urlValue,
			hostDocument: options.hostDocument,
			resolveUrl: options.resolveUrl,
			namespaceCustomProps: this.namespaceCustomProps,
			scopeViewportUnits: this.scopeViewportUnits,
			onEvent: (ev) => this.forwardEventToWorker(ev),
			onLayoutSync: (entries) => {
				if (this.disposed || entries.length === 0) return;
				this.sendToWorker(WIRE_OP.LAYOUT_SYNC, { entries });
			},
			onMediaEvent: (ev) => {
				if (this.disposed) return;
				this.sendToWorker(WIRE_OP.MEDIA_EVENT, ev);
			},
			onCanvasTransfer: (nodeId, offscreen) => {
				if (this.disposed) return;
				if (this.inProcessRuntime) {
					this.inProcessRuntime.handleMessage({
						opcode: WIRE_OP.CANVAS_TRANSFER,
						nodeId,
						offscreen,
					});
					return;
				}
				this.handle.postMessage(
					{ opcode: WIRE_OP.CANVAS_TRANSFER, nodeId, offscreen },
					[offscreen],
				);
			},
			onHostInteract: options.onHostInteract,
		});

		const resolvedWorkerUrl =
			!options.inProcess && typeof Worker === 'function'
				? (options.workerUrl ?? defaultWorkerUrl())
				: undefined;
		const useRealWorker =
			!options.inProcess &&
			typeof resolvedWorkerUrl === 'string' &&
			resolvedWorkerUrl.length > 0 &&
			typeof Worker === 'function';
		this.useRealWorker = useRealWorker;

		if (options.pool) {
			this.pool = options.pool;
			this.ownsPool = false;
		} else {
			this.pool = new WorkerPool({
				workerFactory: useRealWorker
					? () => new Worker(resolvedWorkerUrl!) as unknown as PoolWorkerLike
					: undefined,
			});
			this.ownsPool = true;
		}

		this.handle = this.pool.acquire(this.tabId, this.originValue);
		this.worker = this.pool.getWorker(this.tabId);

		if (useRealWorker && this.worker) {
			this.inProcessRuntime = null;
			this.dialogBuffer = allocateDialogBuffer();
			this.syncLayoutBuffer = allocateLayoutBuffer();
			const listener = (ev: PoolWorkerMessageEvent) => {
				this.handleWorkerInbound(ev.data, ev.ports);
			};
			if (typeof this.worker.addEventListener === 'function') {
				this.worker.addEventListener('message', listener);
			} else if (typeof this.worker.onMessage === 'function') {
				this.worker.onMessage(listener);
			}
			this.sendToWorker(WIRE_OP.INIT, {
				tabId: this.tabId,
				url: this.urlValue,
				origin: this.originValue,
				initialCookies: this.currentCookies,
			});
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
		} else {
			// In-process VdomWorkerRuntime still communicates strictly over binary
			// WireProtocol frames (zero JSON).
			this.dialogBuffer = null;
			this.syncLayoutBuffer = null;
			this.inProcessRuntime = new VdomWorkerRuntime(
				(msg, transfer) => {
					const ports = Array.isArray(transfer)
						? (transfer.filter(
								(item) =>
									item &&
									typeof (item as VdomPortLike).postMessage === 'function',
							) as unknown as readonly MessagePortLike[])
						: undefined;
					this.handleWorkerInbound(msg, ports);
				},
				{
					fetchResource: this.resolveResourceLoader(),
					fetchBinaryResource: this.resolveBinaryResourceLoader(),
					onSyncDialog: this.onDialog,
				},
			);
			this.sendToWorker(WIRE_OP.INIT, {
				tabId: this.tabId,
				url: this.urlValue,
				origin: this.originValue,
				initialCookies: this.currentCookies,
			});
		}
	}

	get url(): string {
		return this.urlValue;
	}

	get title(): string {
		return this.titleValue;
	}

	get loading(): boolean {
		return this.loadingValue;
	}

	get origin(): string {
		return this.originValue;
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

	private loadHTMLInternal(
		html: string,
		url: string | undefined,
		recordMode: 'push' | 'replace' | 'none',
	): void {
		if (this.disposed) return;
		const prevUrl = this.urlValue;
		if (url) {
			this.urlValue = url;
			this.originValue = originOf(url);
			this.recordHistory(url, recordMode);
		} else if (this.historyEntries.length === 0) {
			this.recordHistory(this.urlValue, 'push');
		}
		this.titleValue = '';
		if (this.urlValue !== prevUrl) {
			this.onUrlChange?.(this.urlValue);
		}
		this.sendToWorker(WIRE_OP.LOAD_HTML, {
			html,
			url: this.urlValue,
			initialCookies: this.currentCookies,
		});
	}

	/** Loads HTML into the worker's VirtualDocument and flushes mutations to the closed ShadowRoot. */
	loadHTML(html: string, url?: string): void {
		this.loadHTMLInternal(html, url, 'push');
	}

	private async navigateInternal(
		url: string,
		init: ShadowNavigateInit | undefined,
		historyMode: 'push' | 'replace' | 'none',
	): Promise<void> {
		if (this.disposed) return;
		if (!this.fetchHtml) {
			throw new Error(
				'ShadowFrame.navigate() requires a fetchHtml loader option',
			);
		}
		const prevUrl = this.urlValue;
		this.onWillNavigate?.(url, Boolean(init?.userInitiated));
		this.urlValue = url;
		this.originValue = originOf(url);
		this.recordHistory(url, historyMode);
		if (url !== prevUrl) {
			this.onUrlChange?.(url);
		}
		this.setLoading(true);
		try {
			const html = init
				? await this.fetchHtml(url, init)
				: await this.fetchHtml(url);
			if (this.disposed) return;
			this.loadHTMLInternal(html, url, 'none');
		} catch (err) {
			this.setLoading(false);
			throw err;
		}
	}

	/** Fetches HTML via `fetchHtml` and renders it inside the closed ShadowRoot. */
	async navigate(url: string, init?: ShadowNavigateInit): Promise<void> {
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
	eval<T = unknown>(code: string): Promise<T> {
		if (this.disposed) {
			return Promise.reject(new Error('ShadowFrame is disposed'));
		}
		const seq = this.nextSeq();
		return new Promise<T>((resolve, reject) => {
			this.pendingEvals.set(seq, {
				resolve: resolve as (v: unknown) => void,
				reject,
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

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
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
		for (const child of this.children.values()) {
			child.dispose();
		}
		this.children.clear();
		this.pendingChildren.clear();
		this.sendToWorker(WIRE_OP.DISPOSE, { tabId: this.tabId });
		if (this.inProcessRuntime) {
			this.inProcessRuntime.dispose();
		}
		this.onDisposeCb?.();
		this.handle.dispose();
		this.viewport.dispose();
		if (this.ownsPool) {
			this.pool.dispose();
		}
	}

	/** Alias for `dispose()` matching `Frame.destroy()`. */
	destroy(): void {
		this.dispose();
	}

	private resolveResourceLoader(): VdomResourceLoader | undefined {
		if (this.fetchResource) return this.fetchResource;
		if (this.fetchHtml) {
			const loader = this.fetchHtml;
			return (url: string) => loader(url);
		}
		return undefined;
	}

	private resolveBinaryResourceLoader(
		allowNativeFetch = false,
	): WorkerBinaryFetchFn | undefined {
		if (this.fetchBinaryResource) return this.fetchBinaryResource;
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
					body: dialogEncoder.encode(String(text ?? '')),
				};
			};
		}
		if (allowNativeFetch && typeof globalThis.fetch === 'function') {
			return async (url, init): Promise<WorkerBinaryFetchResult> => {
				const method = (init?.method ?? 'GET').toUpperCase();
				let body: BodyInit | undefined;
				if (init?.body !== undefined && method !== 'GET' && method !== 'HEAD') {
					if (typeof init.body === 'string') {
						body = init.body;
					} else if (init.body instanceof Uint8Array) {
						if (init.body.buffer instanceof ArrayBuffer) {
							body = init.body as Uint8Array<ArrayBuffer>;
						} else {
							const copy = new Uint8Array(init.body.byteLength);
							copy.set(init.body);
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
				const headers: Record<string, string> = {};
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
		const buf = encodeWireFrame(opcode, payload, {
			seq: seq ?? this.nextSeq(),
			hasPorts,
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
		this.handle.postMessage(buf, transfer);
	}

	private forwardEventToWorker(event: ForwardedViewportEvent): void {
		if (this.disposed) return;
		this.sendToWorker(WIRE_OP.EVENT, {
			...event,
			...(event.movementX !== undefined ? { movementX: event.movementX } : {}),
			...(event.movementY !== undefined ? { movementY: event.movementY } : {}),
			...(event.pointerLockNodeId !== undefined
				? { pointerLockNodeId: event.pointerLockNodeId }
				: {}),
			...(event.fullscreenNodeId !== undefined
				? { fullscreenNodeId: event.fullscreenNodeId }
				: {}),
		});
	}

	private handleWorkerInbound(
		rawData: unknown,
		_ports?: readonly MessagePortLike[],
	): void {
		if (this.disposed) return;
		if (!isWireFrame(rawData)) return;

		const frame = decodeWireFrame<Record<string, unknown>>(rawData);
		this.stats.framesReceived += 1;
		this.stats.wireBytesReceived += frame.wireBytes;

		switch (frame.opcode) {
			case WIRE_OP.MUTATIONS: {
				const bytes = frame.payload as unknown as Uint8Array;
				if (bytes instanceof Uint8Array && bytes.byteLength > 0) {
					const ab = bytes.buffer.slice(
						bytes.byteOffset,
						bytes.byteOffset + bytes.byteLength,
					) as ArrayBuffer;
					this.viewport.enqueueTransferable(ab);
					this.viewport.flush();
					if (this.pendingChildren.size > 0) {
						for (const [nodeId, spec] of Array.from(
							this.pendingChildren.entries(),
						)) {
							this.pendingChildren.delete(nodeId);
							this.mountVirtualizedChild(nodeId, spec.src, spec.srcdoc);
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
				const nodeId = Number(frame.payload.nodeId);
				const src =
					typeof frame.payload.src === 'string' ? frame.payload.src : '';
				const srcdoc =
					typeof frame.payload.srcdoc === 'string' ? frame.payload.srcdoc : '';
				if (Number.isFinite(nodeId)) {
					this.mountVirtualizedChild(nodeId, src, srcdoc);
				}
				break;
			}
			case WIRE_OP.CHILD_FRAME_NAVIGATE: {
				const nodeId = Number(frame.payload.nodeId);
				const src =
					typeof frame.payload.src === 'string' ? frame.payload.src : '';
				const srcdoc =
					typeof frame.payload.srcdoc === 'string' ? frame.payload.srcdoc : '';
				const existing = this.children.get(nodeId);
				if (existing) {
					existing.src = src;
					const sendChildLoad = (html: string, targetUrl: string) => {
						const buf = encodeWireFrame(WIRE_OP.LOAD_HTML, {
							html,
							url: targetUrl,
						});
						if (existing.runtime) {
							existing.runtime.handleMessage(buf);
						} else if (existing.handle) {
							existing.handle.postMessage(buf, [buf]);
						}
					};
					if (srcdoc) {
						sendChildLoad(srcdoc, src || 'about:srcdoc');
					} else if (src && this.fetchHtml) {
						void this.fetchHtml(src).then((html) => {
							if (this.disposed || !this.children.has(nodeId)) return;
							sendChildLoad(html, src);
						});
					}
				} else if (Number.isFinite(nodeId)) {
					this.mountVirtualizedChild(nodeId, src, srcdoc);
				}
				break;
			}
			case WIRE_OP.CHILD_FRAME_REMOVE: {
				const nodeId = Number(frame.payload.nodeId);
				this.pendingChildren.delete(nodeId);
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
				if (navUrl) {
					if (this.onNavigate) {
						this.onNavigate(navUrl, {
							method,
							body,
							contentType,
							target,
							tabId: this.tabId,
						});
					} else if (this.fetchHtml) {
						const headers = contentType
							? { 'content-type': contentType }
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
				if (frame.payload && typeof frame.payload === 'object') {
					this.viewport.handleMediaCommand(frame.payload);
				}
				break;
			}
			case WIRE_OP.CANVAS_FRAME: {
				const p = frame.payload;
				if (p && typeof p === 'object') {
					const nodeId = Number(p.nodeId);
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
						this.sendToWorker(WIRE_OP.WS_EVENT, ev),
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
				if (customKind === 'FETCH_RESOURCE') {
					this.handleFetchResourceRequest(frame.payload, (reply) =>
						this.sendToWorker(WIRE_OP.CUSTOM, reply),
					);
				} else if (customKind === 'FETCH_BINARY_RESOURCE') {
					this.handleFetchBinaryResourceRequest(frame.payload, (reply) =>
						this.sendToWorker(WIRE_OP.CUSTOM, reply),
					);
				} else if (customKind === 'WINDOW_OPEN') {
					this.onOpen?.({
						url:
							typeof frame.payload.url === 'string'
								? frame.payload.url
								: 'about:blank',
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
					});
				} else if (customKind === 'TITLE_CHANGE') {
					const nextTitle =
						typeof frame.payload.title === 'string'
							? frame.payload.title
							: String(frame.payload.title ?? '');
					if (nextTitle !== this.titleValue) {
						this.titleValue = nextTitle;
						this.onTitleChange?.(nextTitle);
					}
				} else if (customKind === 'URL_CHANGE') {
					const nextUrl =
						typeof frame.payload.url === 'string' ? frame.payload.url : '';
					if (nextUrl && nextUrl !== this.urlValue) {
						this.urlValue = nextUrl;
						this.originValue = originOf(nextUrl);
						this.onUrlChange?.(nextUrl);
					}
				} else if (customKind === 'COOKIE_CHANGE') {
					const cookie =
						typeof frame.payload.cookie === 'string'
							? frame.payload.cookie
							: '';
					this.currentCookies = cookie;
					this.onCookieChange?.(cookie);
				} else if (customKind === 'AD_SLOT') {
					this.onAdSlot?.(frame.payload.slot ?? frame.payload);
				} else if (customKind === 'LOAD_STATE') {
					this.setLoading(Boolean(frame.payload.loading));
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
		if (!loader || !resUrl) {
			sendReply({
				kind: 'FETCH_RESOURCE_RESULT',
				requestId,
				ok: false,
				error: !resUrl
					? 'Missing resource URL'
					: 'No fetchResource loader configured',
			});
			return;
		}
		void loader(resUrl, {
			kind: resourceKind,
			method: typeof payload.method === 'string' ? payload.method : 'GET',
			headers:
				payload.headers && typeof payload.headers === 'object'
					? (payload.headers as Record<string, string>)
					: undefined,
			body: typeof payload.body === 'string' ? payload.body : undefined,
		}).then(
			(text) => {
				if (this.disposed) return;
				sendReply({
					kind: 'FETCH_RESOURCE_RESULT',
					requestId,
					ok: true,
					text: String(text ?? ''),
				});
			},
			(err) => {
				if (this.disposed) return;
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
	}

	private handleFetchBinaryResourceRequest(
		payload: Record<string, unknown>,
		sendReply: (reply: Record<string, unknown>) => void,
	): void {
		const requestId = Number(payload.requestId);
		const resUrl = typeof payload.url === 'string' ? payload.url : '';
		const loader = this.resolveBinaryResourceLoader(true);
		if (!loader || !resUrl) {
			sendReply({
				type: 'FETCH_BINARY_RESOURCE_RESULT',
				kind: 'FETCH_BINARY_RESOURCE_RESULT',
				requestId,
				ok: false,
				error: !resUrl
					? 'Missing resource URL'
					: 'No fetchBinaryResource loader configured',
			});
			return;
		}
		const method = typeof payload.method === 'string' ? payload.method : 'GET';
		const headers =
			payload.headers && typeof payload.headers === 'object'
				? (payload.headers as Record<string, string>)
				: undefined;
		const body =
			typeof payload.body === 'string' || payload.body instanceof Uint8Array
				? payload.body
				: undefined;
		void loader(resUrl, { method, headers, body }).then(
			(result) => {
				if (this.disposed) return;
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
						status: Number(result.status ?? 200),
						statusText: String(result.statusText ?? 'OK'),
						url: String(result.url || resUrl),
						headers: result.headers ?? {},
						body: rawBody,
					},
				});
			},
			(err) => {
				if (this.disposed) return;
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
			const protocols = Array.isArray(payload.protocols)
				? payload.protocols.map((p) => String(p))
				: typeof payload.protocols === 'string' && payload.protocols
					? [payload.protocols]
					: [];
			const prev = sockets.get(wsId);
			if (prev) {
				try {
					prev.close(1000, 'replaced');
				} catch {
					// Ignore close errors.
				}
				sockets.delete(wsId);
			}
			const onopen = (protocol: string, extensions: string): void => {
				if (this.disposed) return;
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
				if (this.disposed) return;
				if (typeof rawData === 'string') {
					sendWsEvent({ type: 'message', wsId, data: rawData });
					return;
				}
				if (rawData instanceof Uint8Array) {
					sendWsEvent({ type: 'message', wsId, data: rawData });
					return;
				}
				if (rawData instanceof ArrayBuffer) {
					sendWsEvent({
						type: 'message',
						wsId,
						data: new Uint8Array(rawData),
					});
					return;
				}
				if (ArrayBuffer.isView(rawData)) {
					const view = rawData as ArrayBufferView;
					sendWsEvent({
						type: 'message',
						wsId,
						data: new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
					});
					return;
				}
				if (typeof Blob !== 'undefined' && rawData instanceof Blob) {
					void rawData.arrayBuffer().then((buf) => {
						if (this.disposed || !sockets.has(wsId)) return;
						sendWsEvent({
							type: 'message',
							wsId,
							data: new Uint8Array(buf),
						});
					});
				}
			};
			const onclose = (code: number, reason: string): void => {
				sockets.delete(wsId);
				if (this.disposed) return;
				const numericCode = typeof code === 'number' ? code : 1005;
				sendWsEvent({
					type: 'close',
					wsId,
					code: numericCode,
					reason: typeof reason === 'string' ? reason : '',
					wasClean: numericCode === 1000,
				});
			};
			const onerror = (_error: string): void => {
				if (this.disposed) return;
				sendWsEvent({ type: 'error', wsId });
			};

			if (!wsUrl) {
				onerror('Invalid WebSocket URL');
				onclose(1006, 'Invalid WebSocket URL');
				return;
			}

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
					sockets.set(wsId, { send, close });
				} catch (err) {
					const msg =
						err instanceof Error
							? err.message
							: String(err ?? 'WebSocket connect failed');
					onerror(msg);
					onclose(1006, msg);
				}
				return;
			}

			if (typeof globalThis.WebSocket !== 'function') {
				onerror('WebSocket is not available');
				onclose(1006, 'WebSocket unavailable');
				return;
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
				sockets.set(wsId, {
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
				});
			} catch (err) {
				const msg =
					err instanceof Error ? err.message : String(err ?? 'WebSocket error');
				onerror(msg);
				onclose(1006, msg);
			}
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

	private mountVirtualizedChild(
		nodeId: number,
		src: string,
		srcdoc: string,
	): void {
		if (this.children.has(nodeId)) {
			this.children.get(nodeId)!.dispose();
			this.children.delete(nodeId);
		}
		const childTabId = `${this.tabId}:child:${nodeId}`;
		const childUrl = src || (srcdoc ? 'about:srcdoc' : 'about:blank');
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
				childHandleRef.postMessage(buf, [buf]);
			}
		};

		const childViewport = this.viewport.mountChildViewport(nodeId, {
			instanceId: childTabId,
			baseUrl: childUrl,
			hostDocument: this.hostDocument,
			resolveUrl: this.resolveUrl,
			namespaceCustomProps: this.namespaceCustomProps,
			scopeViewportUnits: this.scopeViewportUnits,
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
			onCanvasTransfer: (childNodeId, offscreen) => {
				if (this.disposed) return;
				if (childRuntimeRef) {
					childRuntimeRef.handleMessage({
						opcode: WIRE_OP.CANVAS_TRANSFER,
						nodeId: childNodeId,
						offscreen,
					});
				} else if (childHandleRef) {
					childHandleRef.postMessage(
						{ opcode: WIRE_OP.CANVAS_TRANSFER, nodeId: childNodeId, offscreen },
						[offscreen],
					);
				}
			},
		});
		if (!childViewport) {
			this.pendingChildren.set(nodeId, { src, srcdoc });
			return;
		}

		const childHandle = this.pool.spawnChildFrame(
			this.tabId,
			childTabId,
			childOrigin,
			this.useRealWorker ? { sameOriginShare: false } : undefined,
		);
		childHandleRef = childHandle;
		const childWorker = this.useRealWorker
			? this.pool.getWorker(childTabId)
			: null;
		const childDialogBuffer =
			this.useRealWorker && childWorker ? allocateDialogBuffer() : null;
		const childSyncLayoutBuffer =
			this.useRealWorker && childWorker ? allocateLayoutBuffer() : null;

		const handleChildOutbound = (msg: unknown): void => {
			if (this.disposed || !isWireFrame(msg)) return;
			const decoded = decodeWireFrame<Record<string, unknown>>(msg);
			this.stats.framesReceived += 1;
			this.stats.wireBytesReceived += decoded.wireBytes;
			if (
				decoded.opcode === WIRE_OP.MUTATIONS &&
				decoded.payload instanceof Uint8Array &&
				decoded.payload.byteLength > 0
			) {
				const ab = decoded.payload.buffer.slice(
					decoded.payload.byteOffset,
					decoded.payload.byteOffset + decoded.payload.byteLength,
				) as ArrayBuffer;
				childViewport.enqueueTransferable(ab);
				childViewport.flush();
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
				if (navUrl && this.fetchHtml) {
					const headers = contentType
						? { 'content-type': contentType }
						: undefined;
					void this.fetchHtml(navUrl, { method, body, headers }).then(
						(html) => {
							if (this.disposed || !this.children.has(nodeId)) return;
							const rec = this.children.get(nodeId);
							if (rec) rec.src = navUrl;
							sendToChild(WIRE_OP.LOAD_HTML, { html, url: navUrl });
						},
					);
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
				childViewport.handleMediaCommand(decoded.payload);
			} else if (
				decoded.opcode === WIRE_OP.CANVAS_FRAME &&
				decoded.payload &&
				typeof decoded.payload === 'object'
			) {
				const p = decoded.payload;
				const targetNodeId = Number(p.nodeId);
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
			} else if (
				decoded.opcode === WIRE_OP.WS_CMD &&
				decoded.payload &&
				typeof decoded.payload === 'object'
			) {
				this.handleWsCommand(
					decoded.payload,
					childSockets,
					(ev) => sendToChild(WIRE_OP.WS_EVENT, ev),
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
				decoded.payload?.kind === 'WINDOW_OPEN'
			) {
				this.onOpen?.({
					url:
						typeof decoded.payload.url === 'string'
							? decoded.payload.url
							: 'about:blank',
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
			} else if (decoded.opcode === WIRE_OP.ERROR) {
				const errMsg =
					typeof decoded.payload?.message === 'string'
						? decoded.payload.message
						: 'VdomWorkerRuntime error';
				this.onError?.(new Error(errMsg));
			}
		};

		let childRuntime: VdomWorkerRuntime | null = null;
		if (this.useRealWorker && childWorker) {
			const childListener = (ev: PoolWorkerMessageEvent) => {
				handleChildOutbound(ev.data);
			};
			if (typeof childWorker.addEventListener === 'function') {
				childWorker.addEventListener('message', childListener);
			} else if (typeof childWorker.onMessage === 'function') {
				childWorker.onMessage(childListener);
			}
			sendToChild(WIRE_OP.INIT, {
				tabId: childTabId,
				url: childUrl,
				origin: childOrigin,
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
			sendToChild(WIRE_OP.INIT, {
				tabId: childTabId,
				url: childUrl,
				origin: childOrigin,
			});
		}

		const record: ShadowFrameChildRecord = {
			nodeId,
			tabId: childTabId,
			origin: childOrigin,
			src: childUrl,
			viewport: childViewport,
			runtime: childRuntime,
			handle: childHandle,
			dispose: () => {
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
					const buf = encodeWireFrame(WIRE_OP.DISPOSE, { tabId: childTabId });
					childHandle.postMessage(buf, [buf]);
				}
				childHandle.dispose();
				this.viewport.unmountChildViewport(nodeId);
			},
		};
		this.children.set(nodeId, record);
		this.onChildFrame?.(record);

		if (srcdoc) {
			sendToChild(WIRE_OP.LOAD_HTML, {
				html: srcdoc,
				url: childUrl,
			});
		} else if (src && this.fetchHtml) {
			void this.fetchHtml(src).then((html) => {
				if (this.disposed || !this.children.has(nodeId)) return;
				sendToChild(WIRE_OP.LOAD_HTML, {
					html,
					url: src,
				});
			});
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
