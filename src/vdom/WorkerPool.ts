// Chromium-style SiteInstance Worker Pool with ACTIVE / BACKGROUND / FROZEN /
// DISPOSED lifecycle states, automatic background tab freezing and multiplexing,
// and zero workers or timers created until requested.

export type WorkerTabState = 'ACTIVE' | 'BACKGROUND' | 'FROZEN' | 'DISPOSED';

export interface PoolWorkerLike {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	terminate(): void;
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
	const listeners: Array<(msg: unknown) => void> = [];
	let terminated = false;
	return {
		postMessage(message: unknown) {
			if (terminated) return;
			for (const fn of listeners) fn({ siteKey, message });
		},
		terminate() {
			terminated = true;
			listeners.length = 0;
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
	private readonly slots = new Map<number, WorkerSlot>();
	private readonly siteToSlot = new Map<string, number>();
	private readonly tabs = new Map<string, TabRecord>();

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
		for (const tabId of Array.from(this.tabs.keys())) {
			this.release(tabId);
		}
		for (const slot of this.slots.values()) {
			slot.worker.terminate();
			this.terminatedWorkerCount++;
		}
		this.slots.clear();
		this.siteToSlot.clear();
	}

	private assignSlot(record: TabRecord): void {
		// Reuse existing SiteInstance worker for the same siteKey (Chromium SiteInstance model).
		const existingSlotId = this.siteToSlot.get(record.siteKey);
		if (existingSlotId !== undefined) {
			const slot = this.slots.get(existingSlotId);
			if (slot) {
				slot.tabs.add(record.tabId);
				record.slotId = slot.id;
				return;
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
				this.siteToSlot.set(record.siteKey, leastLoaded.id);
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
		this.siteToSlot.set(record.siteKey, id);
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
			get tabId() {
				return tabId;
			},
			get siteKey() {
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
}
