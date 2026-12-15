// Dedicated Web Worker runtime for Stomp VirtualDOM tabs and nested frames.
// Instantiates an isolated StompRealm, VirtualDocument, ScopedStyleEngine, and
// MutationRing producer; virtualizes <iframe> tags into CHILD_FRAME_* wire
// messages for nested closed ShadowRoot viewports; and communicates over the
// zero-JSON LZ4-compressed binary WireProtocol with zero-copy ArrayBuffer
// transfers. Importing this module is side-effect-free outside
// DedicatedWorkerGlobalScope.

import { StompRealm } from '../realm/StompRealm';
import { MUTATION_OP, MutationRing } from './MutationRing';
import { ScopedStyleEngine } from './ScopedCSS';
import type { ForwardedViewportEvent } from './ViewportHost';
import {
	VirtualCustomEvent,
	VirtualDocument,
	VirtualElement,
	VirtualEvent,
	VirtualNode,
	type DocumentMutationEvent,
} from './VirtualDOM';
import {
	decodeWireFrame,
	isWireFrame,
	sendWireFrame,
	WIRE_OP,
	type WireEncodeOptions,
	type WireMessageTarget,
	type WireOpcode,
} from './WireProtocol';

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
	html?: string;
	origin?: string;
}

export interface VdomWorkerLoadHtmlMessage {
	type: 'LOAD_HTML';
	url?: string;
	html: string;
}

export interface VdomWorkerEvalMessage {
	type: 'EVAL';
	code: string;
	requestId: string | number;
}

export interface VdomWorkerEventMessage {
	type: 'EVENT';
	event?: ForwardedViewportEvent;
	nodeId?: number;
	eventType?: string;
	bubbles?: boolean;
	cancelable?: boolean;
	value?: string;
	key?: string;
	clientX?: number;
	clientY?: number;
}

export interface VdomWorkerPortConnectMessage {
	type: 'PORT_CONNECT';
	port?: MessagePortLike;
	peerId?: string;
	peerOrigin?: string;
	targetOrigin?: string;
}

export interface VdomWorkerDisposeMessage {
	type: 'DISPOSE';
}

export type VdomWorkerInboundMessage =
	| VdomWorkerInitMessage
	| VdomWorkerLoadHtmlMessage
	| VdomWorkerEvalMessage
	| VdomWorkerEventMessage
	| VdomWorkerPortConnectMessage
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

export interface VdomWorkerRuntimeOptions {
	/** Use binary LZ4 WireProtocol for all egress frames (default `true`). */
	useWireProtocol?: boolean;
}

interface IframeTrackEntry {
	src: string;
	srcdoc: string;
	emitted: boolean;
}

interface PeerPortEntry {
	peerId: string;
	peerOrigin?: string;
	port: MessagePortLike;
}

function deriveOrigin(url: string, explicitOrigin?: string): string {
	if (explicitOrigin) return explicitOrigin;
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

export class VdomWorkerRuntime {
	private readonly wireTarget: WireMessageTarget;
	private readonly useWireProtocol: boolean;

	private tabId = '';
	private instanceId = '';
	private url = 'about:blank';
	private origin = 'null';
	private initialized = false;
	private disposed = false;

	private realm: StompRealm | null = null;
	private doc: VirtualDocument | null = null;
	private styleEngine: ScopedStyleEngine | null = null;
	private mutationRing: MutationRing | null = null;
	private pendingMutationCount = 0;

	private readonly iframeNodes = new Map<number, IframeTrackEntry>();
	private readonly styleSheetIds = new Map<number, number>();
	private readonly peerPorts = new Map<string, PeerPortEntry>();
	private nextPeerId = 1;

	constructor(
		target: WireMessageTarget | VdomWorkerPostFn,
		options: VdomWorkerRuntimeOptions = {},
	) {
		this.wireTarget = toWireTarget(target);
		this.useWireProtocol = options.useWireProtocol !== false;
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
		this.wireTarget.postMessage({
			type: plainType,
			...(typeof payload === 'object' && payload !== null
				? (payload as Record<string, unknown>)
				: { payload }),
		});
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

		// Plain-object fallback for direct unit-test injection.
		const msg = raw as VdomWorkerInboundMessage | null;
		if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
			return;
		}
		if (this.disposed && msg.type !== 'DISPOSE') {
			return;
		}

		switch (msg.type) {
			case 'INIT':
				this.handleInit(msg);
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
			case 'PORT_CONNECT':
				this.handlePortConnect(msg, ports);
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
					html: typeof data.html === 'string' ? data.html : undefined,
					origin: typeof data.origin === 'string' ? data.origin : undefined,
				});
				break;
			case WIRE_OP.LOAD_HTML:
				this.handleLoadHtml({
					type: 'LOAD_HTML',
					url: typeof data.url === 'string' ? data.url : undefined,
					html: String(data.html ?? ''),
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
			case WIRE_OP.EVENT:
				this.handleEvent({
					type: 'EVENT',
					event: data.event as ForwardedViewportEvent | undefined,
					nodeId: typeof data.nodeId === 'number' ? data.nodeId : undefined,
					eventType:
						typeof data.eventType === 'string'
							? data.eventType
							: typeof data.type === 'string'
								? data.type
								: undefined,
					bubbles: typeof data.bubbles === 'boolean' ? data.bubbles : undefined,
					cancelable:
						typeof data.cancelable === 'boolean' ? data.cancelable : undefined,
					value: typeof data.value === 'string' ? data.value : undefined,
					key: typeof data.key === 'string' ? data.key : undefined,
					clientX: typeof data.clientX === 'number' ? data.clientX : undefined,
					clientY: typeof data.clientY === 'number' ? data.clientY : undefined,
				});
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
			case WIRE_OP.DISPOSE:
				this.dispose();
				break;
			default:
				break;
		}
	}

	private handleInit(msg: VdomWorkerInitMessage): void {
		if (this.initialized) {
			this.teardownSession();
		}

		this.tabId = msg.tabId;
		this.instanceId = msg.instanceId ?? msg.tabId;
		this.url = msg.url ?? 'about:blank';
		this.origin = deriveOrigin(this.url, msg.origin);

		this.mutationRing = msg.sharedBuffer
			? new MutationRing({ sharedBuffer: msg.sharedBuffer })
			: new MutationRing({ useSharedArrayBuffer: false });

		this.doc = new VirtualDocument({ url: this.url });
		this.styleEngine = new ScopedStyleEngine(this.instanceId);
		this.realm = new StompRealm({
			id: this.instanceId,
			origin: this.origin,
			url: this.url,
		});

		this.doc.setMutationSink((ev) => this.onDocumentMutation(ev));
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
	}

	private handleLoadHtml(msg: VdomWorkerLoadHtmlMessage): void {
		if (!this.initialized || !this.doc || !this.styleEngine) return;
		if (msg.url) {
			this.url = msg.url;
			this.origin = deriveOrigin(msg.url);
		}
		this.iframeNodes.clear();
		this.styleSheetIds.clear();
		this.styleEngine.clear();
		this.loadHtmlInternal(msg.html);
	}

	private loadHtmlInternal(html: string): void {
		if (!this.doc) return;
		this.doc.parseHTML(html);
		this.flushMutations();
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
			const safeValue = typeof rawResult === 'function' ? undefined : rawResult;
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

	private handleEvent(msg: VdomWorkerEventMessage): void {
		if (!this.initialized || !this.doc || this.doc.isDisposed) return;

		const ev: ForwardedViewportEvent | null = msg.event
			? msg.event
			: typeof msg.nodeId === 'number' && typeof msg.eventType === 'string'
				? {
						type: msg.eventType,
						nodeId: msg.nodeId,
						bubbles: msg.bubbles ?? true,
						cancelable: msg.cancelable ?? true,
						value: msg.value,
						key: msg.key,
						clientX: msg.clientX,
						clientY: msg.clientY,
					}
				: null;

		if (!ev || ev.nodeId < 0 || !ev.type) return;

		const target = this.doc.getNodeById(ev.nodeId);
		if (!target) return;

		const hasDetail =
			ev.key !== undefined ||
			ev.clientX !== undefined ||
			ev.clientY !== undefined ||
			ev.value !== undefined;
		const vEvent = hasDetail
			? new VirtualCustomEvent(ev.type, {
					bubbles: ev.bubbles,
					cancelable: ev.cancelable,
					detail: ev,
				})
			: new VirtualEvent(ev.type, {
					bubbles: ev.bubbles,
					cancelable: ev.cancelable,
				});

		target.dispatchEvent(vEvent);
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
		if (this.useWireProtocol) {
			sendWireFrame(entry.port, WIRE_OP.POST_MESSAGE, payload);
		} else {
			entry.port.postMessage({ type: 'STOMP_PEER_MSG', ...payload });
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
		this.pushMutation({
			op: MUTATION_OP.SET_SHEET,
			sheetId,
			cssText: css,
		});
		this.flushMutations();
		return sheetId;
	}

	flushMutations(): number {
		if (!this.mutationRing || this.pendingMutationCount === 0) return 0;
		const count = this.pendingMutationCount;
		this.pendingMutationCount = 0;

		if (this.mutationRing.mode === 'sab') {
			this.send(
				WIRE_OP.MUTATIONS,
				this.useWireProtocol
					? new Uint8Array(0)
					: { tabId: this.tabId, mode: 'sab', count },
				'STOMP_MUTATIONS',
			);
			return count;
		}

		const buffer = this.mutationRing.flushTransferable();
		if (!buffer) return 0;
		// Pass raw Uint8Array so WireProtocol skips TLV and LZ4-compresses directly.
		this.send(WIRE_OP.MUTATIONS, new Uint8Array(buffer), 'STOMP_MUTATIONS');
		return count;
	}

	private pushMutation(cmd: Parameters<MutationRing['push']>[0]): void {
		if (!this.mutationRing) return;
		if (this.mutationRing.push(cmd)) {
			this.pendingMutationCount++;
		}
	}

	private onDocumentMutation(ev: DocumentMutationEvent): void {
		switch (ev.kind) {
			case 'createElement':
				this.pushMutation({
					op: MUTATION_OP.CREATE_EL,
					nodeId: ev.nodeId,
					tagName: ev.tagName,
				});
				if (ev.tagName === 'iframe') {
					this.iframeNodes.set(ev.nodeId, {
						src: '',
						srcdoc: '',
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
					if (attrLower === 'src' || attrLower === 'srcdoc') {
						if (attrLower === 'src') iframeEntry.src = ev.value;
						else iframeEntry.srcdoc = ev.value;
						const node = this.doc?.getNodeById(ev.nodeId);
						if (iframeEntry.emitted) {
							this.emitChildFrameNavigate(ev.nodeId, iframeEntry);
						} else if (node && node.parentNode !== null) {
							this.emitChildFrameCreate(ev.nodeId, iframeEntry);
						}
					}
				}
				break;
			}
			case 'removeAttribute':
				this.pushMutation({
					op: MUTATION_OP.REMOVE_ATTR,
					nodeId: ev.nodeId,
					name: ev.name,
				});
				break;
			case 'append': {
				this.pushMutation({
					op: MUTATION_OP.APPEND,
					parentId: ev.parentId,
					childId: ev.childId,
				});
				this.inspectInsertedNode(ev.parentId, ev.childId);
				break;
			}
			case 'insertBefore': {
				this.pushMutation({
					op: MUTATION_OP.INSERT_BEFORE,
					parentId: ev.parentId,
					childId: ev.childId,
					refId: ev.refId,
				});
				this.inspectInsertedNode(ev.parentId, ev.childId);
				break;
			}
			case 'remove': {
				this.pushMutation({
					op: MUTATION_OP.REMOVE,
					parentId: ev.parentId,
					childId: ev.childId,
				});
				const removedIframe = this.iframeNodes.get(ev.childId);
				if (removedIframe && removedIframe.emitted) {
					removedIframe.emitted = false;
					this.send(
						WIRE_OP.CHILD_FRAME_REMOVE,
						{ parentTabId: this.tabId, nodeId: ev.childId },
						'STOMP_CHILD_FRAME_REMOVE',
					);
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
				if (
					textNode?.parentNode instanceof VirtualElement &&
					textNode.parentNode.localName === 'style'
				) {
					this.syncStyleElement(textNode.parentNode);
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
		}
	}

	private inspectInsertedNode(parentId: number, childId: number): void {
		if (!this.doc) return;
		const parent = this.doc.getNodeById(parentId);
		const child = this.doc.getNodeById(childId);

		if (parent instanceof VirtualElement && parent.localName === 'style') {
			this.syncStyleElement(parent);
		}
		if (!child) return;

		this.walkInsertedSubtree(child);
	}

	private walkInsertedSubtree(node: VirtualNode): void {
		if (node instanceof VirtualElement) {
			if (node.localName === 'iframe') {
				let entry = this.iframeNodes.get(node.nodeId);
				if (!entry) {
					entry = { src: '', srcdoc: '', emitted: false };
					this.iframeNodes.set(node.nodeId, entry);
				}
				entry.src = node.getAttribute('src') ?? entry.src;
				entry.srcdoc = node.getAttribute('srcdoc') ?? entry.srcdoc;
				if (!entry.emitted) {
					this.emitChildFrameCreate(node.nodeId, entry);
				}
			} else if (node.localName === 'style') {
				this.syncStyleElement(node);
			}
		}

		for (let i = 0; i < node.childNodes.length; i++) {
			this.walkInsertedSubtree(node.childNodes[i]);
		}
	}

	private emitChildFrameCreate(nodeId: number, entry: IframeTrackEntry): void {
		entry.emitted = true;
		this.send(
			WIRE_OP.CHILD_FRAME_CREATE,
			{
				parentTabId: this.tabId,
				nodeId,
				src: entry.src,
				srcdoc: entry.srcdoc,
			},
			'STOMP_CHILD_FRAME',
		);
	}

	private emitChildFrameNavigate(
		nodeId: number,
		entry: IframeTrackEntry,
	): void {
		this.send(
			WIRE_OP.CHILD_FRAME_NAVIGATE,
			{
				parentTabId: this.tabId,
				nodeId,
				src: entry.src,
				srcdoc: entry.srcdoc,
			},
			'STOMP_CHILD_FRAME',
		);
	}

	private syncStyleElement(styleEl: VirtualElement): void {
		if (!this.styleEngine || !this.mutationRing) return;
		const css = styleEl.textContent;
		if (!css.trim()) return;

		const prevSheetId = this.styleSheetIds.get(styleEl.nodeId);
		if (prevSheetId !== undefined) {
			this.styleEngine.removeStylesheet(prevSheetId);
		}
		const { sheetId } = this.styleEngine.addStylesheet(css, {
			baseUrl: this.url,
			namespaceCustomProps: true,
			scopeViewportUnits: true,
		});
		this.styleSheetIds.set(styleEl.nodeId, sheetId);
		this.pushMutation({
			op: MUTATION_OP.SET_SHEET,
			sheetId,
			cssText: css,
		});
	}

	private teardownSession(): void {
		if (this.doc) {
			this.doc.setMutationSink(null);
			this.doc.dispose();
			this.doc = null;
		}
		if (this.realm) {
			this.realm.dispose();
			this.realm = null;
		}
		if (this.styleEngine) {
			this.styleEngine.clear();
			this.styleEngine = null;
		}
		this.mutationRing = null;
		this.pendingMutationCount = 0;
		this.iframeNodes.clear();
		this.styleSheetIds.clear();
		for (const entry of this.peerPorts.values()) {
			entry.port.onmessage = null;
			entry.port.close?.();
		}
		this.peerPorts.clear();
		this.initialized = false;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		const tabId = this.tabId;
		this.teardownSession();
		this.send(WIRE_OP.DISPOSE, { tabId }, 'STOMP_DISPOSED');
	}
}

// Auto-attach only inside a real DedicatedWorkerGlobalScope so importing this
// module in Node or the browser main thread has zero global side effects.
if (
	typeof DedicatedWorkerGlobalScope !== 'undefined' &&
	typeof self !== 'undefined' &&
	self instanceof DedicatedWorkerGlobalScope
) {
	const workerSelf = self as DedicatedWorkerGlobalScope;
	const runtime = new VdomWorkerRuntime(workerSelf);
	workerSelf.onmessage = (event: MessageEvent) => {
		runtime.handleMessage(
			event.data,
			event.ports as unknown as MessagePortLike[],
		);
	};
}
