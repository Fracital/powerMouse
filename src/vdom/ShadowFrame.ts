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
} from './vdomWorker';
import {
	ViewportHost,
	type ForwardedViewportEvent,
	type HostDocumentLike,
	type HostElementLike,
	type HostInteractEvent,
} from './ViewportHost';
import {
	decodeWireFrame,
	encodeWireFrame,
	isWireFrame,
	WIRE_OP,
	type WireOpcode,
} from './WireProtocol';
import {
	WorkerPool,
	type MessagePortLike,
	type PoolWorkerLike,
	type PoolWorkerMessageEvent,
	type WorkerTabHandle,
} from './WorkerPool';

export type RenderMode = 'shadow' | 'iframe';

/** ShadowRoot-first rendering is the default mode for Stomp viewports. */
export const DEFAULT_RENDER_MODE: RenderMode = 'shadow';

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
	/** Optional HTML loader for `navigate(url)` and virtualized `<iframe src="...">`. */
	fetchHtml?: (url: string) => Promise<string>;
	/** Namespace CSS custom properties inside the ShadowRoot (default true). */
	namespaceCustomProps?: boolean;
	/** Scope viewport units (`vw`/`vh`) to container query units (`cqw`/`cqh`) (default true). */
	scopeViewportUnits?: boolean;
	/** Called when the worker emits a console / error notification. */
	onError?: (error: Error) => void;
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

interface PendingEval {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

export class ShadowFrame {
	readonly tabId: string;
	readonly container: HostElementLike;
	readonly viewport: ViewportHost;
	readonly renderMode: RenderMode = 'shadow';

	private urlValue: string;
	private originValue: string;
	private readonly pool: WorkerPool;
	private readonly ownsPool: boolean;
	private readonly handle: WorkerTabHandle;
	private readonly worker: PoolWorkerLike | null;
	private readonly inProcessRuntime: VdomWorkerRuntime | null;
	private readonly fetchHtml?: (url: string) => Promise<string>;
	private readonly resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	private readonly hostDocument?: HostDocumentLike;
	private readonly onError?: (error: Error) => void;
	private readonly onChildFrame?: (child: ShadowFrameChildRecord) => void;
	private readonly namespaceCustomProps: boolean;
	private readonly scopeViewportUnits: boolean;

	private readonly children = new Map<number, ShadowFrameChildRecord>();
	private readonly pendingChildren = new Map<
		number,
		{ src: string; srcdoc: string }
	>();
	private readonly pendingEvals = new Map<number, PendingEval>();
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
		this.fetchHtml = options.fetchHtml;
		this.resolveUrl = options.resolveUrl;
		this.hostDocument = options.hostDocument;
		this.onError = options.onError;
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
			onHostInteract: options.onHostInteract,
		});

		const useRealWorker =
			!options.inProcess &&
			typeof options.workerUrl === 'string' &&
			options.workerUrl.length > 0 &&
			typeof Worker === 'function';

		if (options.pool) {
			this.pool = options.pool;
			this.ownsPool = false;
		} else {
			this.pool = new WorkerPool({
				workerFactory: useRealWorker
					? () => new Worker(options.workerUrl!) as unknown as PoolWorkerLike
					: undefined,
			});
			this.ownsPool = true;
		}

		this.handle = this.pool.acquire(this.tabId, this.originValue);
		this.worker = this.pool.getWorker(this.tabId);

		if (useRealWorker && this.worker) {
			this.inProcessRuntime = null;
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
			});
		} else {
			// In-process VdomWorkerRuntime still communicates strictly over binary
			// WireProtocol frames (zero JSON).
			this.inProcessRuntime = new VdomWorkerRuntime((msg, transfer) => {
				const ports = Array.isArray(transfer)
					? (transfer.filter(
							(item) =>
								item &&
								typeof (item as VdomPortLike).postMessage === 'function',
						) as unknown as readonly MessagePortLike[])
					: undefined;
				this.handleWorkerInbound(msg, ports);
			});
			this.sendToWorker(WIRE_OP.INIT, {
				tabId: this.tabId,
				url: this.urlValue,
				origin: this.originValue,
			});
		}
	}

	get url(): string {
		return this.urlValue;
	}

	get origin(): string {
		return this.originValue;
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

	/** Loads HTML into the worker's VirtualDocument and flushes mutations to the closed ShadowRoot. */
	loadHTML(html: string, url?: string): void {
		if (this.disposed) return;
		if (url) {
			this.urlValue = url;
			this.originValue = originOf(url);
		}
		this.sendToWorker(WIRE_OP.LOAD_HTML, {
			html,
			url: this.urlValue,
		});
	}

	/** Fetches HTML via `fetchHtml` and renders it inside the closed ShadowRoot. */
	async navigate(url: string): Promise<void> {
		if (this.disposed) return;
		this.urlValue = url;
		this.originValue = originOf(url);
		if (!this.fetchHtml) {
			throw new Error(
				'ShadowFrame.navigate() requires a fetchHtml loader option',
			);
		}
		const html = await this.fetchHtml(url);
		if (this.disposed) return;
		this.loadHTML(html, url);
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
		for (const child of this.children.values()) {
			child.dispose();
		}
		this.children.clear();
		this.pendingChildren.clear();
		this.sendToWorker(WIRE_OP.DISPOSE, { tabId: this.tabId });
		if (this.inProcessRuntime) {
			this.inProcessRuntime.dispose();
		}
		this.handle.dispose();
		this.viewport.dispose();
		if (this.ownsPool) {
			this.pool.dispose();
		}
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
		this.sendToWorker(WIRE_OP.EVENT, event);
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
					if (srcdoc && existing.runtime) {
						const buf = encodeWireFrame(WIRE_OP.LOAD_HTML, {
							html: srcdoc,
							url: src || 'about:srcdoc',
						});
						existing.runtime.handleMessage(buf);
					} else if (src && this.fetchHtml && existing.runtime) {
						void this.fetchHtml(src).then((html) => {
							if (this.disposed || !this.children.has(nodeId)) return;
							const buf = encodeWireFrame(WIRE_OP.LOAD_HTML, {
								html,
								url: src,
							});
							existing.runtime?.handleMessage(buf);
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
		const childViewport = this.viewport.mountChildViewport(nodeId, {
			instanceId: childTabId,
			baseUrl: childUrl,
			hostDocument: this.hostDocument,
			resolveUrl: this.resolveUrl,
			namespaceCustomProps: this.namespaceCustomProps,
			scopeViewportUnits: this.scopeViewportUnits,
		});
		if (!childViewport) {
			this.pendingChildren.set(nodeId, { src, srcdoc });
			return;
		}

		const childHandle = this.pool.spawnChildFrame(
			this.tabId,
			childTabId,
			childOrigin,
		);

		const childRuntime = new VdomWorkerRuntime((msg) => {
			if (this.disposed || !isWireFrame(msg)) return;
			const decoded = decodeWireFrame<Uint8Array>(msg);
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
			}
		});

		childRuntime.handleMessage(
			encodeWireFrame(WIRE_OP.INIT, {
				tabId: childTabId,
				url: childUrl,
				origin: childOrigin,
			}),
		);

		const record: ShadowFrameChildRecord = {
			nodeId,
			tabId: childTabId,
			origin: childOrigin,
			src: childUrl,
			viewport: childViewport,
			runtime: childRuntime,
			handle: childHandle,
			dispose: () => {
				childRuntime.dispose();
				childHandle.dispose();
				this.viewport.unmountChildViewport(nodeId);
			},
		};
		this.children.set(nodeId, record);
		this.onChildFrame?.(record);

		if (srcdoc) {
			childRuntime.handleMessage(
				encodeWireFrame(WIRE_OP.LOAD_HTML, {
					html: srcdoc,
					url: childUrl,
				}),
			);
		} else if (src && this.fetchHtml) {
			void this.fetchHtml(src).then((html) => {
				if (this.disposed || !this.children.has(nodeId)) return;
				childRuntime.handleMessage(
					encodeWireFrame(WIRE_OP.LOAD_HTML, {
						html,
						url: src,
					}),
				);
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
