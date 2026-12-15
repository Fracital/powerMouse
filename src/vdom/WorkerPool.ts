// Chromium-style SiteInstance Worker Pool with ACTIVE / BACKGROUND / FROZEN /
// DISPOSED lifecycle states, automatic background tab freezing and multiplexing,
// and zero workers or timers created until requested.

import {
	encodeWireFrame,
	sendWireFrame,
	WIRE_OP,
	type WireEncodeOptions,
	type WireOpcode,
} from './WireProtocol';

export type WorkerTabState = 'ACTIVE' | 'BACKGROUND' | 'FROZEN' | 'DISPOSED';

export interface MessagePortEventLike {
	readonly data: unknown;
	readonly ports?: readonly MessagePortLike[];
}

export interface MessagePortLike {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	start?(): void;
	close(): void;
	onmessage?: ((event: any) => void) | null;
	addEventListener?(type: 'message', listener: (event: any) => void): void;
	removeEventListener?(type: 'message', listener: (event: any) => void): void;
}

export interface PoolWorkerMessageEvent {
	readonly siteKey: string;
	readonly data: unknown;
	readonly message: unknown;
	readonly ports: readonly MessagePortLike[];
	readonly transfer?: readonly Transferable[];
}

export interface PoolWorkerLike {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	terminate(): void;
	onMessage?(listener: (event: PoolWorkerMessageEvent) => void): () => void;
	addEventListener?(
		type: 'message',
		listener: (event: PoolWorkerMessageEvent) => void,
	): void;
	removeEventListener?(
		type: 'message',
		listener: (event: PoolWorkerMessageEvent) => void,
	): void;
}

export interface WorkerChannelLink {
	readonly channelId: string;
	readonly tabIdA: string;
	readonly tabIdB: string;
	readonly originA: string;
	readonly originB: string;
	readonly portA: MessagePortLike;
	readonly portB: MessagePortLike;
	readonly closed: boolean;
	close(): void;
}

export interface SpawnChildFrameOptions {
	sameOriginShare?: boolean;
}

export interface ThreadedFrameHandle extends WorkerTabHandle {
	readonly parentTabId: string;
	readonly origin: string;
	readonly sameOrigin: boolean;
	readonly sharedWorker: boolean;
	readonly channel: WorkerChannelLink | null;
}

export interface WorkerPoolOptions {
	maxActiveWorkers?: number;
	freezeAfterMs?: number;
	strictSiteIsolation?: boolean;
	workerFactory?: (siteKey: string) => PoolWorkerLike;
	onStateChange?: (
		tabId: string,
		prevState: WorkerTabState,
		nextState: WorkerTabState,
	) => void;
}

export interface WorkerTabHandle {
	readonly tabId: string;
	readonly siteKey: string;
	readonly state: WorkerTabState;
	readonly workerId: number | null;
	postMessage(message: unknown, transfer?: Transferable[]): boolean;
	activate(): void;
	background(): void;
	freeze(): void;
	dispose(): void;
}

export interface WorkerPoolStats {
	activeWorkers: number;
	maxActiveWorkers: number;
	totalTabs: number;
	activeTabs: number;
	backgroundTabs: number;
	frozenTabs: number;
	disposedTabs: number;
	spawnedWorkerCount: number;
	terminatedWorkerCount: number;
}

interface WorkerSlot {
	id: number;
	siteKey: string;
	siteKeys: Set<string>;
	worker: PoolWorkerLike;
	tabs: Set<string>;
}

interface TabRecord {
	tabId: string;
	siteKey: string;
	state: WorkerTabState;
	slotId: number | null;
	lastActiveAt: number;
	freezeTimer: ReturnType<typeof setTimeout> | null;
	queuedMessages: Array<{ message: unknown; transfer?: Transferable[] }>;
	channels: Set<string>;
	parentTabId: string | null;
	children: Set<string>;
	childMeta: {
		sameOrigin: boolean;
		sharedWorker: boolean;
		channelId: string | null;
	} | null;
}

interface ChannelRecord {
	channelId: string;
	tabIdA: string;
	tabIdB: string;
	originA: string;
	originB: string;
	portA: MessagePortLike;
	portB: MessagePortLike;
	closed: boolean;
}

function isPortLike(value: unknown): value is MessagePortLike {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as MessagePortLike).postMessage === 'function' &&
		typeof (value as MessagePortLike).close === 'function'
	);
}

function createInProcessPortPair(): {
	port1: MessagePortLike;
	port2: MessagePortLike;
} {
	interface InternalPort extends MessagePortLike {
		_deliver(data: unknown, ports: readonly MessagePortLike[]): void;
		_peer: InternalPort | null;
	}

	const makePort = (): InternalPort => {
		const listeners = new Set<(event: MessagePortEventLike) => void>();
		const queue: Array<{ data: unknown; ports: readonly MessagePortLike[] }> =
			[];
		let started = false;
		let closed = false;
		let onmessageHandler: ((event: MessagePortEventLike) => void) | null = null;

		const flush = (): void => {
			if (!started || closed) return;
			while (queue.length > 0 && !closed) {
				const item = queue.shift()!;
				const event: MessagePortEventLike = {
					data: item.data,
					ports: item.ports,
				};
				if (onmessageHandler) {
					onmessageHandler(event);
				}
				for (const fn of Array.from(listeners)) {
					fn(event);
				}
			}
		};

		const port: InternalPort = {
			_peer: null,
			get onmessage(): ((event: MessagePortEventLike) => void) | null {
				return onmessageHandler;
			},
			set onmessage(fn: ((event: MessagePortEventLike) => void) | null) {
				onmessageHandler = fn;
				if (fn !== null) {
					started = true;
					queueMicrotask(flush);
				}
			},
			postMessage(message: unknown, transfer?: Transferable[]): void {
				if (closed || !port._peer) return;
				const peer = port._peer;
				const transferredPorts: MessagePortLike[] = [];
				if (transfer) {
					for (const item of transfer) {
						if (isPortLike(item)) transferredPorts.push(item);
					}
				}
				queueMicrotask(() => {
					peer._deliver(message, transferredPorts);
				});
			},
			start(): void {
				started = true;
				flush();
			},
			close(): void {
				closed = true;
				listeners.clear();
				queue.length = 0;
				onmessageHandler = null;
				port._peer = null;
			},
			addEventListener(
				type: 'message',
				listener: (event: MessagePortEventLike) => void,
			): void {
				if (type !== 'message' || closed) return;
				listeners.add(listener);
			},
			removeEventListener(
				type: 'message',
				listener: (event: MessagePortEventLike) => void,
			): void {
				if (type !== 'message') return;
				listeners.delete(listener);
			},
			_deliver(data: unknown, ports: readonly MessagePortLike[]): void {
				if (closed) return;
				if (!started) {
					queue.push({ data, ports });
					return;
				}
				const event: MessagePortEventLike = { data, ports };
				if (onmessageHandler) {
					onmessageHandler(event);
				}
				for (const fn of Array.from(listeners)) {
					fn(event);
				}
			},
		};
		return port;
	};

	const port1 = makePort();
	const port2 = makePort();
	port1._peer = port2;
	port2._peer = port1;
	return { port1, port2 };
}

function createMessageChannelPair(): {
	port1: MessagePortLike;
	port2: MessagePortLike;
} {
	if (typeof MessageChannel === 'function') {
		const channel = new MessageChannel();
		return {
			port1: channel.port1,
			port2: channel.port2,
		};
	}
	return createInProcessPortPair();
}

function defaultMaxWorkers(): number {
	const cores =
		typeof navigator !== 'undefined' &&
		typeof navigator.hardwareConcurrency === 'number' &&
		navigator.hardwareConcurrency > 0
			? navigator.hardwareConcurrency
			: 2;
	return Math.min(4, Math.max(1, cores));
}

function defaultWorkerFactory(siteKey: string): PoolWorkerLike {
	// Lightweight in-process worker stub when no Worker script URL is provided.
	const listeners = new Set<(event: PoolWorkerMessageEvent) => void>();
	let terminated = false;
	return {
		postMessage(message: unknown, transfer?: Transferable[]): void {
			if (terminated) return;
			const ports: MessagePortLike[] = [];
			if (transfer) {
				for (const item of transfer) {
					if (isPortLike(item)) ports.push(item);
				}
			}
			const event: PoolWorkerMessageEvent = {
				siteKey,
				data: message,
				message,
				ports,
				transfer,
			};
			for (const fn of Array.from(listeners)) {
				fn(event);
			}
		},
		onMessage(listener: (event: PoolWorkerMessageEvent) => void): () => void {
			if (!terminated) {
				listeners.add(listener);
			}
			return (): void => {
				listeners.delete(listener);
			};
		},
		addEventListener(
			type: 'message',
			listener: (event: PoolWorkerMessageEvent) => void,
		): void {
			if (type !== 'message' || terminated) return;
			listeners.add(listener);
		},
		removeEventListener(
			type: 'message',
			listener: (event: PoolWorkerMessageEvent) => void,
		): void {
			if (type !== 'message') return;
			listeners.delete(listener);
		},
		terminate(): void {
			terminated = true;
			listeners.clear();
		},
	};
}

export class WorkerPool {
	readonly maxActiveWorkers: number;
	readonly freezeAfterMs: number;
	readonly strictSiteIsolation: boolean;

	private readonly workerFactory: (siteKey: string) => PoolWorkerLike;
	private readonly onStateChange?: (
		tabId: string,
		prevState: WorkerTabState,
		nextState: WorkerTabState,
	) => void;

	private nextSlotId = 1;
	private nextChannelId = 1;
	private readonly slots = new Map<number, WorkerSlot>();
	private readonly siteToSlot = new Map<string, number>();
	private readonly tabs = new Map<string, TabRecord>();
	private readonly channels = new Map<string, ChannelRecord>();

	private spawnedWorkerCount = 0;
	private terminatedWorkerCount = 0;
	private disposedTabCount = 0;
	private disposed = false;

	constructor(options: WorkerPoolOptions = {}) {
		this.maxActiveWorkers = Math.max(
			1,
			options.maxActiveWorkers ?? defaultMaxWorkers(),
		);
		this.freezeAfterMs = Math.max(0, options.freezeAfterMs ?? 30_000);
		this.strictSiteIsolation = options.strictSiteIsolation === true;
		this.workerFactory = options.workerFactory ?? defaultWorkerFactory;
		this.onStateChange = options.onStateChange;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	get activeWorkerCount(): number {
		return this.slots.size;
	}

	get activeChannelCount(): number {
		return this.channels.size;
	}

	acquire(tabId: string, siteKey: string): WorkerTabHandle {
		if (this.disposed) {
			throw new Error('WorkerPool is disposed');
		}
		if (this.tabs.has(tabId)) {
			throw new Error(`WorkerPool tab '${tabId}' already exists`);
		}

		const record: TabRecord = {
			tabId,
			siteKey,
			state: 'ACTIVE',
			slotId: null,
			lastActiveAt: Date.now(),
			freezeTimer: null,
			queuedMessages: [],
			channels: new Set(),
			parentTabId: null,
			children: new Set(),
			childMeta: null,
		};
		this.tabs.set(tabId, record);
		try {
			this.assignSlot(record);
		} catch (err) {
			this.tabs.delete(tabId);
			throw err;
		}

		return this.createHandle(tabId);
	}

	getTabState(tabId: string): WorkerTabState | null {
		return this.tabs.get(tabId)?.state ?? null;
	}

	getWorker(tabId: string): PoolWorkerLike | null {
		const record = this.tabs.get(tabId);
		if (!record || record.slotId === null) return null;
		return this.slots.get(record.slotId)?.worker ?? null;
	}

	postWireFrame(
		tabId: string,
		opcode: WireOpcode,
		payload?: unknown,
		ports?: MessagePortLike[],
		opts?: WireEncodeOptions,
	): boolean {
		const hasPorts = Boolean(ports && ports.length > 0);
		const buf = encodeWireFrame(opcode, payload, { ...opts, hasPorts });
		const transfer: Transferable[] = [buf];
		if (ports && ports.length > 0) {
			for (let i = 0; i < ports.length; i++) {
				transfer.push(ports[i] as unknown as Transferable);
			}
		}
		return this.postMessage(tabId, buf, transfer);
	}

	connectTabs(tabIdA: string, tabIdB: string): WorkerChannelLink {
		if (this.disposed) {
			throw new Error('WorkerPool is disposed');
		}
		const recA = this.tabs.get(tabIdA);
		if (!recA || recA.state === 'DISPOSED') {
			throw new Error(`WorkerPool tab '${tabIdA}' does not exist`);
		}
		const recB = this.tabs.get(tabIdB);
		if (!recB || recB.state === 'DISPOSED') {
			throw new Error(`WorkerPool tab '${tabIdB}' does not exist`);
		}

		const channelId = `ch-${this.nextChannelId++}`;
		const { port1, port2 } = createMessageChannelPair();

		const channelRecord: ChannelRecord = {
			channelId,
			tabIdA,
			tabIdB,
			originA: recA.siteKey,
			originB: recB.siteKey,
			portA: port1,
			portB: port2,
			closed: false,
		};
		this.channels.set(channelId, channelRecord);
		recA.channels.add(channelId);
		recB.channels.add(channelId);

		this.postWireFrame(
			tabIdA,
			WIRE_OP.PORT_CONNECT,
			{
				peerTabId: tabIdB,
				peerOrigin: recB.siteKey,
				channelId,
			},
			[port1],
		);
		this.postWireFrame(
			tabIdB,
			WIRE_OP.PORT_CONNECT,
			{
				peerTabId: tabIdA,
				peerOrigin: recA.siteKey,
				channelId,
			},
			[port2],
		);

		return this.createChannelLink(channelRecord);
	}

	disconnectChannel(channelId: string): void {
		const record = this.channels.get(channelId);
		if (!record) return;
		record.closed = true;
		this.channels.delete(channelId);

		const recA = this.tabs.get(record.tabIdA);
		if (recA) {
			recA.channels.delete(channelId);
			if (
				!this.disposed &&
				recA.state !== 'DISPOSED' &&
				recA.state !== 'FROZEN' &&
				recA.slotId !== null
			) {
				const slotA = this.slots.get(recA.slotId);
				if (slotA) {
					sendWireFrame(slotA.worker, WIRE_OP.PORT_DISCONNECT, {
						channelId,
						peerTabId: record.tabIdB,
					});
				}
			}
		}

		const recB = this.tabs.get(record.tabIdB);
		if (recB) {
			recB.channels.delete(channelId);
			if (
				!this.disposed &&
				recB.state !== 'DISPOSED' &&
				recB.state !== 'FROZEN' &&
				recB.slotId !== null
			) {
				const slotB = this.slots.get(recB.slotId);
				if (slotB) {
					sendWireFrame(slotB.worker, WIRE_OP.PORT_DISCONNECT, {
						channelId,
						peerTabId: record.tabIdA,
					});
				}
			}
		}

		try {
			record.portA.close();
		} catch {
			// Port may already be transferred or closed.
		}
		try {
			record.portB.close();
		} catch {
			// Port may already be transferred or closed.
		}
	}

	spawnChildFrame(
		parentTabId: string,
		childTabId: string,
		childOrigin: string,
		options?: SpawnChildFrameOptions,
	): ThreadedFrameHandle {
		if (this.disposed) {
			throw new Error('WorkerPool is disposed');
		}
		const parent = this.tabs.get(parentTabId);
		if (!parent || parent.state === 'DISPOSED') {
			throw new Error(`WorkerPool parent tab '${parentTabId}' does not exist`);
		}
		if (this.tabs.has(childTabId)) {
			throw new Error(`WorkerPool tab '${childTabId}' already exists`);
		}

		const sameOrigin = childOrigin === parent.siteKey;
		const shouldShare = sameOrigin && options?.sameOriginShare !== false;

		if (shouldShare) {
			const parentSlot =
				parent.slotId !== null ? this.slots.get(parent.slotId) : undefined;
			const childRecord: TabRecord = {
				tabId: childTabId,
				siteKey: childOrigin,
				state: parentSlot ? 'ACTIVE' : 'FROZEN',
				slotId: parentSlot ? parentSlot.id : null,
				lastActiveAt: Date.now(),
				freezeTimer: null,
				queuedMessages: [],
				channels: new Set(),
				parentTabId,
				children: new Set(),
				childMeta: {
					sameOrigin: true,
					sharedWorker: true,
					channelId: null,
				},
			};
			this.tabs.set(childTabId, childRecord);
			if (parentSlot) {
				parentSlot.tabs.add(childTabId);
			}
			parent.children.add(childTabId);
			return this.createThreadedFrameHandle(childTabId, null);
		}

		const forceNewSlot = sameOrigin && options?.sameOriginShare === false;
		if (forceNewSlot) {
			const childRecord: TabRecord = {
				tabId: childTabId,
				siteKey: childOrigin,
				state: 'ACTIVE',
				slotId: null,
				lastActiveAt: Date.now(),
				freezeTimer: null,
				queuedMessages: [],
				channels: new Set(),
				parentTabId,
				children: new Set(),
				childMeta: null,
			};
			this.tabs.set(childTabId, childRecord);
			try {
				this.assignSlot(childRecord, true);
			} catch (err) {
				this.tabs.delete(childTabId);
				throw err;
			}
		} else {
			this.acquire(childTabId, childOrigin);
		}

		const childRecord = this.tabs.get(childTabId)!;
		let channel: WorkerChannelLink;
		try {
			channel = this.connectTabs(parentTabId, childTabId);
		} catch (err) {
			this.release(childTabId);
			throw err;
		}

		childRecord.parentTabId = parentTabId;
		childRecord.childMeta = {
			sameOrigin,
			sharedWorker: false,
			channelId: channel.channelId,
		};
		parent.children.add(childTabId);
		return this.createThreadedFrameHandle(childTabId, channel);
	}

	getChildFrames(parentTabId: string): ThreadedFrameHandle[] {
		const parent = this.tabs.get(parentTabId);
		if (!parent) return [];
		const result: ThreadedFrameHandle[] = [];
		for (const childId of parent.children) {
			const child = this.tabs.get(childId);
			if (!child || child.state === 'DISPOSED') continue;
			const channelId = child.childMeta?.channelId ?? null;
			const channelRecord =
				channelId !== null ? (this.channels.get(channelId) ?? null) : null;
			const channel = channelRecord
				? this.createChannelLink(channelRecord)
				: null;
			result.push(this.createThreadedFrameHandle(childId, channel));
		}
		return result;
	}

	broadcastToOrigin(
		origin: string,
		channelName: string,
		data: unknown,
		excludeTabId?: string,
	): number {
		if (this.disposed) return 0;
		let delivered = 0;
		for (const record of this.tabs.values()) {
			if (record.siteKey !== origin) continue;
			if (excludeTabId !== undefined && record.tabId === excludeTabId) continue;
			if (
				record.state === 'FROZEN' ||
				record.state === 'DISPOSED' ||
				record.slotId === null
			) {
				continue;
			}
			const slot = this.slots.get(record.slotId);
			if (!slot) continue;
			sendWireFrame(slot.worker, WIRE_OP.BROADCAST, {
				channelName,
				origin,
				tabId: record.tabId,
				data,
			});
			delivered++;
		}
		return delivered;
	}

	activate(tabId: string): void {
		const record = this.tabs.get(tabId);
		if (!record || record.state === 'DISPOSED') return;

		this.clearFreezeTimer(record);
		const prev = record.state;
		record.lastActiveAt = Date.now();

		if (record.slotId === null) {
			this.assignSlot(record);
		}

		if (prev !== 'ACTIVE') {
			record.state = 'ACTIVE';
			this.onStateChange?.(tabId, prev, 'ACTIVE');
		}

		// Flush any messages buffered while FROZEN.
		if (record.queuedMessages.length > 0 && record.slotId !== null) {
			const slot = this.slots.get(record.slotId);
			if (slot) {
				const pending = record.queuedMessages.splice(
					0,
					record.queuedMessages.length,
				);
				for (const item of pending) {
					slot.worker.postMessage(item.message, item.transfer);
				}
			}
		}
	}

	background(tabId: string): void {
		const record = this.tabs.get(tabId);
		if (!record || record.state === 'DISPOSED' || record.state === 'FROZEN') {
			return;
		}
		const prev = record.state;
		if (prev !== 'BACKGROUND') {
			record.state = 'BACKGROUND';
			this.onStateChange?.(tabId, prev, 'BACKGROUND');
		}

		this.clearFreezeTimer(record);
		if (this.freezeAfterMs > 0) {
			record.freezeTimer = setTimeout(() => {
				record.freezeTimer = null;
				if (record.state === 'BACKGROUND') {
					this.freeze(tabId);
				}
			}, this.freezeAfterMs);
		}
	}

	freeze(tabId: string): void {
		const record = this.tabs.get(tabId);
		if (!record || record.state === 'DISPOSED' || record.state === 'FROZEN') {
			return;
		}
		this.clearFreezeTimer(record);
		const prev = record.state;
		record.state = 'FROZEN';
		this.detachFromSlot(record);
		this.onStateChange?.(tabId, prev, 'FROZEN');
	}

	release(tabId: string): void {
		const record = this.tabs.get(tabId);
		if (!record) return;

		// Recursively dispose all child frames spawned from this tab first.
		for (const childId of Array.from(record.children)) {
			this.release(childId);
		}
		record.children.clear();

		// Detach from parent's child set if this tab is a child frame.
		if (record.parentTabId !== null) {
			const parent = this.tabs.get(record.parentTabId);
			if (parent) {
				parent.children.delete(tabId);
			}
		}

		// Automatically close and detach all channels connected to this tab.
		for (const channelId of Array.from(record.channels)) {
			this.disconnectChannel(channelId);
		}
		record.channels.clear();

		this.clearFreezeTimer(record);
		const prev = record.state;
		record.state = 'DISPOSED';
		record.queuedMessages.length = 0;
		this.detachFromSlot(record);
		this.tabs.delete(tabId);
		this.disposedTabCount++;
		if (prev !== 'DISPOSED') {
			this.onStateChange?.(tabId, prev, 'DISPOSED');
		}
	}

	postMessage(
		tabId: string,
		message: unknown,
		transfer?: Transferable[],
	): boolean {
		const record = this.tabs.get(tabId);
		if (!record || record.state === 'DISPOSED') return false;
		if (record.state === 'FROZEN' || record.slotId === null) {
			record.queuedMessages.push({ message, transfer });
			return false;
		}
		const slot = this.slots.get(record.slotId);
		if (!slot) return false;
		slot.worker.postMessage(message, transfer);
		return true;
	}

	getStats(): WorkerPoolStats {
		let activeTabs = 0;
		let backgroundTabs = 0;
		let frozenTabs = 0;
		for (const tab of this.tabs.values()) {
			if (tab.state === 'ACTIVE') activeTabs++;
			else if (tab.state === 'BACKGROUND') backgroundTabs++;
			else if (tab.state === 'FROZEN') frozenTabs++;
		}
		return {
			activeWorkers: this.slots.size,
			maxActiveWorkers: this.maxActiveWorkers,
			totalTabs: this.tabs.size,
			activeTabs,
			backgroundTabs,
			frozenTabs,
			disposedTabs: this.disposedTabCount,
			spawnedWorkerCount: this.spawnedWorkerCount,
			terminatedWorkerCount: this.terminatedWorkerCount,
		};
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const channelId of Array.from(this.channels.keys())) {
			this.disconnectChannel(channelId);
		}
		for (const tabId of Array.from(this.tabs.keys())) {
			this.release(tabId);
		}
		for (const slot of this.slots.values()) {
			slot.worker.terminate();
			this.terminatedWorkerCount++;
		}
		this.slots.clear();
		this.siteToSlot.clear();
		this.channels.clear();
	}

	private assignSlot(record: TabRecord, forceNewSlot = false): void {
		// Reuse existing SiteInstance worker for the same siteKey (Chromium SiteInstance model).
		if (!forceNewSlot) {
			const existingSlotId = this.siteToSlot.get(record.siteKey);
			if (existingSlotId !== undefined) {
				const slot = this.slots.get(existingSlotId);
				if (slot) {
					slot.tabs.add(record.tabId);
					record.slotId = slot.id;
					return;
				}
			}
		}

		// If we are at maxActiveWorkers, freeze the least-recently-used background
		// slot first to free a worker thread.
		if (this.slots.size >= this.maxActiveWorkers) {
			this.evictBackgroundSlot();
		}

		// If still at capacity (all workers have ACTIVE tabs): under strictSiteIsolation
		// refuse cross-origin multiplexing; otherwise multiplex onto the least-loaded worker.
		if (this.slots.size >= this.maxActiveWorkers) {
			if (this.strictSiteIsolation) {
				throw new Error(
					`WorkerPool capacity (${this.maxActiveWorkers}) reached under strictSiteIsolation for site '${record.siteKey}'`,
				);
			}
			let leastLoaded: WorkerSlot | null = null;
			for (const slot of this.slots.values()) {
				if (!leastLoaded || slot.tabs.size < leastLoaded.tabs.size) {
					leastLoaded = slot;
				}
			}
			if (leastLoaded) {
				leastLoaded.tabs.add(record.tabId);
				leastLoaded.siteKeys.add(record.siteKey);
				record.slotId = leastLoaded.id;
				if (!forceNewSlot) {
					this.siteToSlot.set(record.siteKey, leastLoaded.id);
				}
				return;
			}
		}

		const id = this.nextSlotId++;
		const worker = this.workerFactory(record.siteKey);
		this.spawnedWorkerCount++;
		const slot: WorkerSlot = {
			id,
			siteKey: record.siteKey,
			siteKeys: new Set([record.siteKey]),
			worker,
			tabs: new Set([record.tabId]),
		};
		this.slots.set(id, slot);
		if (!forceNewSlot || !this.siteToSlot.has(record.siteKey)) {
			this.siteToSlot.set(record.siteKey, id);
		}
		record.slotId = id;
	}

	private evictBackgroundSlot(): boolean {
		let candidateSlot: WorkerSlot | null = null;
		let oldestActivity = Number.POSITIVE_INFINITY;

		for (const slot of this.slots.values()) {
			let allBackground = true;
			let slotLatest = 0;
			for (const tabId of slot.tabs) {
				const tab = this.tabs.get(tabId);
				if (!tab) continue;
				if (tab.state === 'ACTIVE') {
					allBackground = false;
					break;
				}
				if (tab.lastActiveAt > slotLatest) slotLatest = tab.lastActiveAt;
			}
			if (allBackground && slotLatest < oldestActivity) {
				oldestActivity = slotLatest;
				candidateSlot = slot;
			}
		}

		if (!candidateSlot) return false;
		for (const tabId of Array.from(candidateSlot.tabs)) {
			this.freeze(tabId);
		}
		return true;
	}

	private detachFromSlot(record: TabRecord): void {
		if (record.slotId === null) return;
		const slot = this.slots.get(record.slotId);
		record.slotId = null;
		if (!slot) return;

		slot.tabs.delete(record.tabId);
		if (slot.tabs.size === 0) {
			slot.worker.terminate();
			this.terminatedWorkerCount++;
			this.slots.delete(slot.id);
			for (const key of slot.siteKeys) {
				if (this.siteToSlot.get(key) === slot.id) {
					this.siteToSlot.delete(key);
				}
			}
			slot.siteKeys.clear();
		} else {
			let hasOtherTabForSite = false;
			for (const otherTabId of slot.tabs) {
				if (this.tabs.get(otherTabId)?.siteKey === record.siteKey) {
					hasOtherTabForSite = true;
					break;
				}
			}
			if (!hasOtherTabForSite) {
				slot.siteKeys.delete(record.siteKey);
				if (this.siteToSlot.get(record.siteKey) === slot.id) {
					this.siteToSlot.delete(record.siteKey);
				}
			}
		}
	}

	private clearFreezeTimer(record: TabRecord): void {
		if (record.freezeTimer !== null) {
			clearTimeout(record.freezeTimer);
			record.freezeTimer = null;
		}
	}

	private createHandle(tabId: string): WorkerTabHandle {
		const tabs = this.tabs;
		return {
			get tabId(): string {
				return tabId;
			},
			get siteKey(): string {
				return tabs.get(tabId)?.siteKey ?? '';
			},
			get state(): WorkerTabState {
				return tabs.get(tabId)?.state ?? 'DISPOSED';
			},
			get workerId(): number | null {
				return tabs.get(tabId)?.slotId ?? null;
			},
			postMessage: (message: unknown, transfer?: Transferable[]): boolean =>
				this.postMessage(tabId, message, transfer),
			activate: (): void => {
				this.activate(tabId);
			},
			background: (): void => {
				this.background(tabId);
			},
			freeze: (): void => {
				this.freeze(tabId);
			},
			dispose: (): void => {
				this.release(tabId);
			},
		};
	}

	private createChannelLink(record: ChannelRecord): WorkerChannelLink {
		return {
			get channelId(): string {
				return record.channelId;
			},
			get tabIdA(): string {
				return record.tabIdA;
			},
			get tabIdB(): string {
				return record.tabIdB;
			},
			get originA(): string {
				return record.originA;
			},
			get originB(): string {
				return record.originB;
			},
			get portA(): MessagePortLike {
				return record.portA;
			},
			get portB(): MessagePortLike {
				return record.portB;
			},
			get closed(): boolean {
				return record.closed;
			},
			close: (): void => {
				this.disconnectChannel(record.channelId);
			},
		};
	}

	private createThreadedFrameHandle(
		tabId: string,
		channel: WorkerChannelLink | null,
	): ThreadedFrameHandle {
		const tabs = this.tabs;
		const initial = tabs.get(tabId);
		const parentTabId = initial?.parentTabId ?? '';
		const origin = initial?.siteKey ?? '';
		const sameOrigin = initial?.childMeta?.sameOrigin ?? false;
		const sharedWorker = initial?.childMeta?.sharedWorker ?? false;

		return {
			get tabId(): string {
				return tabId;
			},
			get siteKey(): string {
				return tabs.get(tabId)?.siteKey ?? origin;
			},
			get state(): WorkerTabState {
				return tabs.get(tabId)?.state ?? 'DISPOSED';
			},
			get workerId(): number | null {
				return tabs.get(tabId)?.slotId ?? null;
			},
			get parentTabId(): string {
				return parentTabId;
			},
			get origin(): string {
				return origin;
			},
			get sameOrigin(): boolean {
				return sameOrigin;
			},
			get sharedWorker(): boolean {
				return sharedWorker;
			},
			get channel(): WorkerChannelLink | null {
				return channel;
			},
			postMessage: (message: unknown, transfer?: Transferable[]): boolean =>
				this.postMessage(tabId, message, transfer),
			activate: (): void => {
				this.activate(tabId);
			},
			background: (): void => {
				this.background(tabId);
			},
			freeze: (): void => {
				this.freeze(tabId);
			},
			dispose: (): void => {
				this.release(tabId);
			},
		};
	}
}
