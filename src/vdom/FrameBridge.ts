// Direct worker-to-worker frame messaging bridge and virtual window hierarchy.
// Zero external dependencies; never touches host window.postMessage.

import {
	decodeWireFrame,
	encodeWireFrame,
	isWireFrame,
	sendWireFrame,
	WIRE_OP,
} from './WireProtocol';

export interface FramePortEventLike {
	readonly data: unknown;
	readonly ports?: readonly FramePortLike[];
}

export interface FramePortLike {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	start?(): void;
	close(): void;
	onmessage?: ((event: any) => void) | null;
	addEventListener?(type: 'message', listener: (event: any) => void): void;
	removeEventListener?(type: 'message', listener: (event: any) => void): void;
}

export interface FramePostMessageEvent {
	readonly type: 'message';
	readonly data: unknown;
	readonly origin: string;
	readonly source: VirtualFrameProxy | null;
	readonly ports: readonly FramePortLike[];
	readonly lastEventId: string;
}

export type FrameMessageListener = (event: FramePostMessageEvent) => void;

export interface VirtualFrameProxyOptions {
	frameId: string;
	origin: string;
	port?: FramePortLike | null;
	parent?: VirtualFrameProxy | null;
	localOrigin?: string | null;
	onLocalDispatch?: (message: unknown, transfer?: Transferable[]) => void;
}

export interface FrameMessageRouterOptions {
	localFrameId?: string;
	localOrigin?: string | null;
}

export interface VirtualWindowNodeSpec {
	frameId: string;
	origin: string;
	port?: FramePortLike | null;
	localOrigin?: string | null;
	children?: VirtualWindowNodeSpec[];
}

export interface VirtualWindowHierarchy {
	readonly top: VirtualFrameProxy;
	readonly framesById: ReadonlyMap<string, VirtualFrameProxy>;
	getFrame(frameId: string): VirtualFrameProxy | null;
	addChild(
		parentFrameId: string,
		spec: VirtualWindowNodeSpec,
	): VirtualFrameProxy;
	removeFrame(frameId: string): boolean;
	dispose(): void;
}

const PARSED_ORIGIN_CACHE_MAX = 256;
const PARSED_ORIGIN_CACHE = new Map<string, string>();

function cacheOrigin(raw: string, normalized: string): string {
	if (PARSED_ORIGIN_CACHE.size >= PARSED_ORIGIN_CACHE_MAX) {
		const oldest = PARSED_ORIGIN_CACHE.keys().next().value;
		if (oldest !== undefined) PARSED_ORIGIN_CACHE.delete(oldest);
	}
	PARSED_ORIGIN_CACHE.set(raw, normalized);
	return normalized;
}

function fastCanonicalOrigin(url: string): string | null {
	const len = url.length;
	let i: number;
	if (
		len > 8 &&
		url.charCodeAt(0) === 104 &&
		url.charCodeAt(1) === 116 &&
		url.charCodeAt(2) === 116 &&
		url.charCodeAt(3) === 112
	) {
		if (
			url.charCodeAt(4) === 115 &&
			url.charCodeAt(5) === 58 &&
			url.charCodeAt(6) === 47 &&
			url.charCodeAt(7) === 47
		) {
			i = 8;
		} else if (
			url.charCodeAt(4) === 58 &&
			url.charCodeAt(5) === 47 &&
			url.charCodeAt(6) === 47
		) {
			i = 7;
		} else {
			return null;
		}
	} else {
		return null;
	}
	const hostStart = i;
	let lastLabelStart = i;
	let prevDot = false;
	for (; i < len; i++) {
		const c = url.charCodeAt(i);
		if (c === 47 || c === 63 || c === 35) break;
		if (c === 46) {
			if (i === hostStart || prevDot) return null;
			prevDot = true;
			lastLabelStart = i + 1;
			continue;
		}
		prevDot = false;
		const isLowerAlpha = c >= 97 && c <= 122;
		const isDigit = c >= 48 && c <= 57;
		if (!isLowerAlpha && !isDigit && c !== 45) return null;
	}
	if (i === hostStart || prevDot) return null;
	// Require the last label to start with [a-z] so IPv4/numeric/hex hosts use URL.
	const lastStart = url.charCodeAt(lastLabelStart);
	if (lastStart < 97 || lastStart > 122) return null;
	return i === len ? url : url.slice(0, i);
}

function normalizeOrigin(origin: string): string {
	if (!origin || origin === 'null') return 'null';
	const cached = PARSED_ORIGIN_CACHE.get(origin);
	if (cached !== undefined) return cached;
	const fast = fastCanonicalOrigin(origin);
	if (fast !== null) return cacheOrigin(origin, fast);
	try {
		const normalized = new URL(origin).origin;
		if (normalized && normalized !== 'null') {
			return cacheOrigin(origin, normalized);
		}
		return normalized;
	} catch {
		return origin;
	}
}

function resolveOriginTarget(targetOrigin: string): string {
	const cached = PARSED_ORIGIN_CACHE.get(targetOrigin);
	if (cached !== undefined) return cached;
	const fast = fastCanonicalOrigin(targetOrigin);
	if (fast !== null) return cacheOrigin(targetOrigin, fast);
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
	return cacheOrigin(targetOrigin, parsed.origin);
}

export class VirtualFrameProxy {
	readonly frameId: string;
	readonly origin: string;

	private readonly normalizedPeerOrigin: string;
	private readonly normalizedLocalOrigin: string;
	private port: FramePortLike | null;
	private _parent: VirtualFrameProxy | null;
	private readonly childFrames: VirtualFrameProxy[] = [];
	private readonly onLocalDispatch?: (
		message: unknown,
		transfer?: Transferable[],
	) => void;
	private _closed = false;

	constructor(options: VirtualFrameProxyOptions) {
		this.frameId = options.frameId;
		this.origin = options.origin;
		this.normalizedPeerOrigin = normalizeOrigin(options.origin);
		this.normalizedLocalOrigin =
			options.localOrigin !== null && options.localOrigin !== undefined
				? normalizeOrigin(options.localOrigin)
				: 'null';
		this.port = options.port ?? null;
		this._parent = options.parent ?? null;
		this.onLocalDispatch = options.onLocalDispatch;
	}

	get closed(): boolean {
		return this._closed;
	}

	get length(): number {
		return this.childFrames.length;
	}

	get frames(): readonly VirtualFrameProxy[] {
		return this.childFrames.slice();
	}

	get self(): VirtualFrameProxy {
		return this;
	}

	get window(): VirtualFrameProxy {
		return this;
	}

	get parent(): VirtualFrameProxy {
		return this._parent ?? this;
	}

	get top(): VirtualFrameProxy {
		if (this._parent === null || this._parent === this) {
			return this;
		}
		let current: VirtualFrameProxy = this._parent;
		const visited = new Set<VirtualFrameProxy>([this]);
		while (current._parent !== null && current._parent !== current) {
			if (visited.has(current)) break;
			visited.add(current);
			current = current._parent;
		}
		return current;
	}

	setParent(parent: VirtualFrameProxy | null): void {
		this._parent = parent;
	}

	attachPort(port: FramePortLike | null): void {
		this.port = port;
	}

	addChild(child: VirtualFrameProxy): void {
		if (!this.childFrames.includes(child)) {
			child.setParent(this);
			this.childFrames.push(child);
		}
	}

	removeChild(child: VirtualFrameProxy): boolean {
		const idx = this.childFrames.indexOf(child);
		if (idx < 0) return false;
		this.childFrames.splice(idx, 1);
		if (child._parent === this) {
			child.setParent(null);
		}
		return true;
	}

	postMessage(
		message: unknown,
		targetOrigin: string,
		transfer?: Transferable[],
	): void {
		if (typeof targetOrigin !== 'string' || targetOrigin.length === 0) {
			throw new SyntaxError(
				`Failed to execute 'postMessage': Invalid target origin '${String(targetOrigin)}'.`,
			);
		}
		if (targetOrigin === '*') {
			if (this._closed) return;
		} else if (targetOrigin === '/') {
			if (this._closed) return;
			if (
				this.normalizedLocalOrigin === 'null' ||
				this.normalizedPeerOrigin === 'null' ||
				this.normalizedLocalOrigin !== this.normalizedPeerOrigin
			) {
				return;
			}
		} else {
			const resolvedOrigin = resolveOriginTarget(targetOrigin);
			if (this._closed) return;
			if (
				this.normalizedPeerOrigin === 'null' ||
				resolvedOrigin !== this.normalizedPeerOrigin
			) {
				// Silent drop on targetOrigin mismatch per the HTML spec.
				return;
			}
		}

		if (this.port) {
			if (transfer && transfer.length > 0) {
				const buf = encodeWireFrame(WIRE_OP.POST_MESSAGE, message, {
					hasPorts: true,
				});
				const transferList: Transferable[] = [buf];
				for (let i = 0; i < transfer.length; i++) {
					transferList.push(transfer[i]);
				}
				this.port.postMessage(buf, transferList);
			} else {
				sendWireFrame(this.port, WIRE_OP.POST_MESSAGE, message);
			}
			return;
		}

		if (this.onLocalDispatch) {
			const cb = this.onLocalDispatch;
			queueMicrotask(() => {
				if (!this._closed) {
					cb(message, transfer);
				}
			});
		}
	}

	close(): void {
		if (this._closed) return;
		this._closed = true;
		this.port = null;
	}

	dispose(): void {
		this.close();
		for (const child of this.childFrames.slice()) {
			try {
				child.dispose();
			} catch {
				// Ignore child dispose errors.
			}
		}
		this.childFrames.length = 0;
		if (this._parent && this._parent !== this) {
			this._parent.removeChild(this);
		}
		this._parent = null;
	}
}

interface AttachedPortEntry {
	readonly peerId: string;
	readonly peerOrigin: string;
	readonly port: FramePortLike;
	readonly proxy: VirtualFrameProxy;
	readonly handler: (event: FramePortEventLike) => void;
	readonly usedAddEventListener: boolean;
}

export class FrameMessageRouter {
	readonly localFrameId: string;
	readonly localOrigin: string | null;

	private readonly ports = new Map<string, AttachedPortEntry>();
	private readonly listeners = new Set<FrameMessageListener>();
	private disposed = false;

	constructor(options: FrameMessageRouterOptions | null = {}) {
		const opts = options ?? {};
		this.localFrameId = opts.localFrameId ?? 'self';
		this.localOrigin = opts.localOrigin ?? null;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	get peerCount(): number {
		return this.ports.size;
	}

	attachPort(
		peerId: string,
		peerOrigin: string,
		port: FramePortLike,
		peerProxy?: VirtualFrameProxy,
	): VirtualFrameProxy {
		if (this.disposed) {
			throw new Error('FrameMessageRouter is disposed');
		}
		if (this.ports.has(peerId)) {
			this.detachPort(peerId);
		}

		const proxy =
			peerProxy ??
			new VirtualFrameProxy({
				frameId: peerId,
				origin: peerOrigin,
				port,
				localOrigin: this.localOrigin,
			});
		if (peerProxy) {
			peerProxy.attachPort(port);
		}

		const handler = (rawEvent: FramePortEventLike): void => {
			if (this.disposed) return;
			const rawData = rawEvent?.data;
			let data: unknown = rawData;
			if (isWireFrame(rawData)) {
				let frame;
				try {
					frame = decodeWireFrame(rawData);
				} catch {
					return;
				}
				if (frame.opcode === WIRE_OP.PORT_DISCONNECT) {
					this.detachPort(peerId);
					return;
				}
				data = frame.payload;
			}
			const event: FramePostMessageEvent = {
				type: 'message',
				data,
				origin: peerOrigin,
				source: proxy,
				ports: Array.isArray(rawEvent?.ports) ? rawEvent.ports : [],
				lastEventId: '',
			};
			for (const listener of Array.from(this.listeners)) {
				listener(event);
			}
		};

		const usedAddEventListener = typeof port.addEventListener === 'function';
		// Register before attaching the listener and calling start() so a
		// synchronous PORT_DISCONNECT flushed by start() can detach cleanly
		// instead of being overwritten by a later ports.set().
		this.ports.set(peerId, {
			peerId,
			peerOrigin,
			port,
			proxy,
			handler,
			usedAddEventListener,
		});
		if (usedAddEventListener) {
			port.addEventListener!('message', handler);
		} else {
			port.onmessage = handler;
		}
		port.start?.();
		return proxy;
	}

	detachPort(peerId: string): boolean {
		const entry = this.ports.get(peerId);
		if (!entry) return false;
		this.ports.delete(peerId);

		try {
			if (
				entry.usedAddEventListener &&
				typeof entry.port.removeEventListener === 'function'
			) {
				entry.port.removeEventListener('message', entry.handler);
			} else if (entry.port.onmessage === entry.handler) {
				entry.port.onmessage = null;
			}
		} catch {
			// Ignore listener removal errors during detach/dispose.
		}

		try {
			entry.port.close();
		} catch {
			// Port may already be closed.
		}
		try {
			entry.proxy.close();
		} catch {
			// Proxy may already be closed.
		}
		return true;
	}

	getPeer(peerId: string): VirtualFrameProxy | null {
		return this.ports.get(peerId)?.proxy ?? null;
	}

	/**
	 * Handles a WorkerPool control message (binary WireProtocol frame or plain
	 * object fallback) for PORT_CONNECT / PORT_DISCONNECT. Returns true if the
	 * message was handled as a port control message.
	 */
	handleWorkerMessage(
		rawData: unknown,
		ports?: readonly FramePortLike[],
	): boolean {
		if (this.disposed) return false;
		if (isWireFrame(rawData)) {
			let frame;
			try {
				frame = decodeWireFrame<{
					peerTabId?: string;
					peerOrigin?: string;
					channelId?: string;
				}>(rawData);
			} catch {
				return false;
			}
			if (frame.opcode === WIRE_OP.PORT_CONNECT) {
				const peerId = frame.payload?.peerTabId;
				const peerOrigin = frame.payload?.peerOrigin ?? 'null';
				const port = ports?.[0];
				if (typeof peerId === 'string' && port) {
					this.attachPort(peerId, peerOrigin, port);
					return true;
				}
				return false;
			}
			if (frame.opcode === WIRE_OP.PORT_DISCONNECT) {
				const peerId = frame.payload?.peerTabId;
				if (typeof peerId === 'string') {
					this.detachPort(peerId);
					return true;
				}
				return false;
			}
			return false;
		}

		// Plain-object fallback for mock tests.
		if (typeof rawData === 'object' && rawData !== null) {
			const msg = rawData as {
				type?: unknown;
				peerTabId?: unknown;
				peerOrigin?: unknown;
			};
			if (msg.type === 'STOMP_PORT_CONNECT') {
				const port = ports?.[0];
				if (typeof msg.peerTabId === 'string' && port) {
					this.attachPort(
						msg.peerTabId,
						typeof msg.peerOrigin === 'string' ? msg.peerOrigin : 'null',
						port,
					);
					return true;
				}
			} else if (msg.type === 'STOMP_PORT_DISCONNECT') {
				if (typeof msg.peerTabId === 'string') {
					this.detachPort(msg.peerTabId);
					return true;
				}
			}
		}
		return false;
	}

	addEventListener(type: 'message', listener: FrameMessageListener): void {
		if (type !== 'message' || this.disposed) return;
		this.listeners.add(listener);
	}

	removeEventListener(type: 'message', listener: FrameMessageListener): void {
		if (type !== 'message') return;
		this.listeners.delete(listener);
	}

	onMessage(listener: FrameMessageListener): () => void {
		this.addEventListener('message', listener);
		return (): void => {
			this.removeEventListener('message', listener);
		};
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const peerId of Array.from(this.ports.keys())) {
			this.detachPort(peerId);
		}
		this.ports.clear();
		this.listeners.clear();
	}
}

export function createVirtualWindowHierarchy(
	rootSpec: VirtualWindowNodeSpec = { frameId: 'top', origin: 'null' },
): VirtualWindowHierarchy {
	const framesById = new Map<string, VirtualFrameProxy>();

	const buildNode = (
		spec: VirtualWindowNodeSpec,
		parent: VirtualFrameProxy | null,
	): VirtualFrameProxy => {
		if (framesById.has(spec.frameId)) {
			throw new Error(`Virtual frame '${spec.frameId}' already exists`);
		}
		const proxy = new VirtualFrameProxy({
			frameId: spec.frameId,
			origin: spec.origin,
			port: spec.port ?? null,
			parent,
			localOrigin: spec.localOrigin ?? null,
		});
		framesById.set(spec.frameId, proxy);
		if (parent) {
			parent.addChild(proxy);
		}
		if (spec.children) {
			for (const childSpec of spec.children) {
				buildNode(childSpec, proxy);
			}
		}
		return proxy;
	};

	const top = buildNode(rootSpec, null);

	const removeRecursive = (frame: VirtualFrameProxy): void => {
		for (const child of frame.frames) {
			removeRecursive(child);
		}
		framesById.delete(frame.frameId);
		try {
			frame.dispose();
		} catch {
			// Ignore dispose errors so sibling and parent teardown continues.
		}
	};

	return {
		top,
		framesById,
		getFrame(frameId: string): VirtualFrameProxy | null {
			return framesById.get(frameId) ?? null;
		},
		addChild(
			parentFrameId: string,
			spec: VirtualWindowNodeSpec,
		): VirtualFrameProxy {
			const parent = framesById.get(parentFrameId);
			if (!parent || parent.closed) {
				throw new Error(
					`Parent virtual frame '${parentFrameId}' does not exist`,
				);
			}
			return buildNode(spec, parent);
		},
		removeFrame(frameId: string): boolean {
			const frame = framesById.get(frameId);
			if (!frame) return false;
			removeRecursive(frame);
			return true;
		},
		dispose(): void {
			removeRecursive(top);
			framesById.clear();
		},
	};
}
