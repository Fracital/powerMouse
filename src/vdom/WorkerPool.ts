// Chromium-style SiteInstance Worker Pool with ACTIVE / BACKGROUND / FROZEN /
// DISPOSED lifecycle states, automatic background tab freezing and multiplexing,
// and zero workers or timers created until requested.

import { fastCanonicalOrigin } from '../urlShape';
import { registerWasmOomReclaimer } from '../wasm/oom';
import {
	encodeWireFrame,
	sendWireFrame,
	WIRE_OP,
	type WireEncodeOptions,
	type WireOpcode,
} from './WireProtocol';

export type WorkerTabState = 'ACTIVE' | 'BACKGROUND' | 'FROZEN' | 'DISPOSED';

export type WorkerIsolationMode = 'site' | 'ad';

export interface AcquireTabOptions {
	isolation?: WorkerIsolationMode;
	dedicated?: boolean;
	origin?: string;
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
	'co.uk',
	'org.uk',
	'ac.uk',
	'gov.uk',
	'net.uk',
	'me.uk',
	'ltd.uk',
	'plc.uk',
	'sch.uk',
	'com.au',
	'net.au',
	'org.au',
	'edu.au',
	'gov.au',
	'asn.au',
	'id.au',
	'co.jp',
	'ne.jp',
	'or.jp',
	'ac.jp',
	'ad.jp',
	'ed.jp',
	'go.jp',
	'gr.jp',
	'lg.jp',
	'com.br',
	'net.br',
	'org.br',
	'gov.br',
	'edu.br',
	'co.nz',
	'net.nz',
	'org.nz',
	'ac.nz',
	'govt.nz',
	'school.nz',
	'co.kr',
	'ne.kr',
	'or.kr',
	're.kr',
	'pe.kr',
	'go.kr',
	'ac.kr',
	'co.in',
	'net.in',
	'org.in',
	'gen.in',
	'firm.in',
	'ind.in',
	'ac.in',
	'edu.in',
	'gov.in',
	'co.za',
	'org.za',
	'net.za',
	'gov.za',
	'ac.za',
	'com.cn',
	'net.cn',
	'org.cn',
	'gov.cn',
	'edu.cn',
	'com.tw',
	'org.tw',
	'net.tw',
	'edu.tw',
	'gov.tw',
	'com.hk',
	'org.hk',
	'net.hk',
	'edu.hk',
	'gov.hk',
	'com.sg',
	'org.sg',
	'net.sg',
	'edu.sg',
	'gov.sg',
	'com.mx',
	'org.mx',
	'net.mx',
	'edu.mx',
	'gob.mx',
	'com.ar',
	'net.ar',
	'org.ar',
	'gov.ar',
	'edu.ar',
	'co.il',
	'org.il',
	'net.il',
	'ac.il',
	'gov.il',
	'co.id',
	'or.id',
	'ac.id',
	'go.id',
	'web.id',
	'co.th',
	'or.th',
	'ac.th',
	'go.th',
	'in.th',
	'com.tr',
	'net.tr',
	'org.tr',
	'gov.tr',
	'edu.tr',
	'com.ua',
	'net.ua',
	'org.ua',
	'gov.ua',
	'edu.ua',
	'com.pl',
	'net.pl',
	'org.pl',
	'edu.pl',
	'gov.pl',
	'co.ke',
	'or.ke',
	'ac.ke',
	'go.ke',
	'com.ng',
	'org.ng',
	'gov.ng',
	'edu.ng',
	'com.eg',
	'edu.eg',
	'gov.eg',
	'com.sa',
	'net.sa',
	'org.sa',
	'edu.sa',
	'gov.sa',
	'com.pk',
	'net.pk',
	'org.pk',
	'edu.pk',
	'gov.pk',
	'com.my',
	'net.my',
	'org.my',
	'edu.my',
	'gov.my',
	'com.ph',
	'net.ph',
	'org.ph',
	'edu.ph',
	'gov.ph',
	'com.vn',
	'net.vn',
	'org.vn',
	'edu.vn',
	'gov.vn',
	'co.cr',
	'com.co',
	'net.co',
	'org.co',
	'edu.co',
	'gov.co',
	'com.pe',
	'org.pe',
	'net.pe',
	'edu.pe',
	'gob.pe',
	'com.ve',
	'net.ve',
	'org.ve',
	'edu.ve',
	'gob.ve',
	'co.ve',
	'com.es',
	'nom.es',
	'org.es',
	'gob.es',
	'edu.es',
	'com.pt',
	'org.pt',
	'net.pt',
	'edu.pt',
	'gov.pt',
	'com.gr',
	'net.gr',
	'org.gr',
	'edu.gr',
	'gov.gr',
	'co.at',
	'or.at',
	'ac.at',
	'gv.at',
	'com.ru',
	'net.ru',
	'org.ru',
	'eu.org',
	'uk.com',
	'us.com',
	'de.com',
	'co.com',
]);

function isCcSecondLevelLabel(label: string): boolean {
	switch (label.length) {
		case 2:
			return (
				label === 'co' ||
				label === 'ac' ||
				label === 'or' ||
				label === 'ne' ||
				label === 'go' ||
				label === 'ed' ||
				label === 'ad' ||
				label === 'gr' ||
				label === 'lg' ||
				label === 'id'
			);
		case 3:
			return (
				label === 'com' ||
				label === 'org' ||
				label === 'net' ||
				label === 'edu' ||
				label === 'gov' ||
				label === 'mil' ||
				label === 'gob' ||
				label === 'sch' ||
				label === 'ltd' ||
				label === 'plc' ||
				label === 'asn' ||
				label === 'nom'
			);
		case 4:
			return label === 'govt';
		default:
			return false;
	}
}

function isIpHostname(host: string): boolean {
	if (host.includes(':') || host.startsWith('[')) return true;
	const len = host.length;
	if (len < 7 || len > 15) return false;
	let dots = 0;
	let digits = 0;
	for (let i = 0; i < len; i++) {
		const c = host.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			if (++digits > 3) return false;
		} else if (c === 46) {
			if (digits === 0 || ++dots > 3) return false;
			digits = 0;
		} else {
			return false;
		}
	}
	return dots === 3 && digits > 0;
}

/**
 * Extracts Chromium-style Schemeful Site (`scheme + eTLD+1`, e.g.
 * `https://krunk.io` or `https://foo.co.uk`) without importing `tldts`.
 */
export function extractSchemefulSite(url: string): string {
	if (!url || typeof url !== 'string') return 'null';
	const trimmed = url.trim();
	if (!trimmed || trimmed === 'null') return 'null';
	const c0 = trimmed.charCodeAt(0) | 32;
	let target = trimmed;
	if (c0 === 97 || c0 === 100 || c0 === 106 || c0 === 118 || c0 === 98) {
		const lower = trimmed.toLowerCase();
		if (
			lower === 'about:blank' ||
			lower === 'about:srcdoc' ||
			lower.startsWith('data:') ||
			lower.startsWith('javascript:') ||
			lower.startsWith('vbscript:')
		) {
			return 'null';
		}
		if (c0 === 98 && lower.startsWith('blob:')) {
			target = trimmed.slice(5);
		}
	}
	let scheme: string;
	let rawHost: string;
	const fastOrigin =
		target.length > 0 && (target.charCodeAt(0) | 32) === 104
			? fastCanonicalOrigin(target)
			: null;
	if (fastOrigin !== null) {
		const isHttps = fastOrigin.charCodeAt(4) === 115;
		scheme = isHttps ? 'https:' : 'http:';
		const rawAuthority = fastOrigin.slice(isHttps ? 8 : 7);
		if (rawAuthority.charCodeAt(0) === 91) {
			const closeBracket = rawAuthority.indexOf(']');
			rawHost =
				closeBracket !== -1
					? rawAuthority.slice(0, closeBracket + 1)
					: rawAuthority;
		} else {
			const colonAt = rawAuthority.lastIndexOf(':');
			rawHost = colonAt !== -1 ? rawAuthority.slice(0, colonAt) : rawAuthority;
		}
	} else {
		if (!target.includes(':')) return 'null';
		let parsed: URL;
		try {
			parsed = new URL(target);
		} catch {
			return 'null';
		}
		if (parsed.protocol === 'file:') {
			return 'file://';
		}
		if (parsed.origin === 'null' || !parsed.hostname) {
			return 'null';
		}
		scheme = parsed.protocol;
		rawHost = parsed.hostname;
	}
	let hostEnd = rawHost.length;
	while (hostEnd > 0 && rawHost.charCodeAt(hostEnd - 1) === 46) hostEnd--;
	const host = hostEnd === rawHost.length ? rawHost : rawHost.slice(0, hostEnd);
	if (!host) return 'null';
	if (isIpHostname(host)) {
		return `${scheme}//${host}`;
	}
	const lastDot = host.lastIndexOf('.');
	if (lastDot === -1) return `${scheme}//${host}`;
	if (
		host.charCodeAt(0) === 46 ||
		lastDot === host.length - 1 ||
		host.includes('..')
	) {
		let tld = '';
		let sld = '';
		let third = '';
		let count = 0;
		let end = host.length;
		while (end > 0 && count < 3) {
			while (end > 0 && host.charCodeAt(end - 1) === 46) end--;
			if (end === 0) break;
			const dot = host.lastIndexOf('.', end - 1);
			const label = host.slice(dot + 1, end);
			if (count === 0) tld = label;
			else if (count === 1) sld = label;
			else third = label;
			count++;
			end = dot;
		}
		if (count <= 2) {
			return count === 2 ? `${scheme}//${sld}.${tld}` : `${scheme}//${tld}`;
		}
		if (
			MULTI_PART_PUBLIC_SUFFIXES.has(`${sld}.${tld}`) ||
			(tld.length === 2 && isCcSecondLevelLabel(sld))
		) {
			return `${scheme}//${third}.${sld}.${tld}`;
		}
		return `${scheme}//${sld}.${tld}`;
	}
	const secondDot = host.lastIndexOf('.', lastDot - 1);
	if (secondDot === -1) return `${scheme}//${host}`;
	const lastTwo = host.slice(secondDot + 1);
	if (
		MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) ||
		(host.length - lastDot === 3 &&
			isCcSecondLevelLabel(host.slice(secondDot + 1, lastDot)))
	) {
		const thirdDot = host.lastIndexOf('.', secondDot - 1);
		return `${scheme}//${thirdDot === -1 ? host : host.slice(thirdDot + 1)}`;
	}
	return `${scheme}//${lastTwo}`;
}

function normalizeSiteKey(siteOrUrl: string): string {
	if (!siteOrUrl) return 'null';
	if (
		siteOrUrl.includes('://') ||
		siteOrUrl.startsWith('about:') ||
		siteOrUrl.startsWith('data:') ||
		siteOrUrl.startsWith('blob:')
	) {
		return extractSchemefulSite(siteOrUrl);
	}
	return siteOrUrl;
}

function extractOriginValue(siteOrUrl: string): string {
	if (!siteOrUrl) return 'null';
	if (siteOrUrl.includes('://')) {
		const fast = fastCanonicalOrigin(siteOrUrl);
		if (fast !== null) return fast;
		try {
			const parsed = new URL(siteOrUrl);
			return parsed.origin === 'null' ? 'null' : parsed.origin;
		} catch {
			return siteOrUrl;
		}
	}
	return siteOrUrl;
}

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
	sameSiteShare?: boolean;
	shareParentWorker?: boolean;
	isolation?: WorkerIsolationMode;
	dedicated?: boolean;
	siteKey?: string;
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
	/** Maximum number of idle (all-background) workers retained in the pool (default: host-scaled 2..4). */
	maxIdleWorkers?: number;
	/** Idle TTL in ms after which an all-background worker is evicted (default: 15000). */
	idleEvictMs?: number;
	freezeAfterMs?: number;
	strictSiteIsolation?: boolean;
	workerFactory?: (
		siteKey: string,
		options?: AcquireTabOptions,
	) => PoolWorkerLike;
	onStateChange?: (
		tabId: string,
		prevState: WorkerTabState,
		nextState: WorkerTabState,
	) => void;
}

export interface WorkerTabHandle {
	readonly tabId: string;
	readonly siteKey: string;
	readonly origin: string;
	readonly isolation: WorkerIsolationMode;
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
	standbyWorkers: number;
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
	dedicated: boolean;
	isolation: WorkerIsolationMode;
	worker: PoolWorkerLike;
	tabs: Set<string>;
	idleSince: number | null;
	idleTimer: ReturnType<typeof setTimeout> | null;
}

interface TabRecord {
	tabId: string;
	siteKey: string;
	origin: string;
	isolation: WorkerIsolationMode;
	dedicated: boolean;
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
			let head = 0;
			while (head < queue.length && !closed) {
				const item = queue[head++];
				const event: MessagePortEventLike = {
					data: item.data,
					ports: item.ports,
				};
				if (onmessageHandler) {
					onmessageHandler(event);
				}
				const n = listeners.size;
				if (n === 1) {
					const first = listeners.values().next().value;
					if (first) first(event);
				} else if (n > 1) {
					for (const fn of [...listeners]) {
						fn(event);
					}
				}
			}
			if (head >= queue.length) {
				queue.length = 0;
			} else if (head > 0) {
				queue.splice(0, head);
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
				let transferredPorts: MessagePortLike[] = [];
				if (transfer) {
					for (let i = 0; i < transfer.length; i++) {
						const item = transfer[i];
						if (isPortLike(item)) {
							if (transferredPorts.length === 0) transferredPorts = [item];
							else transferredPorts.push(item);
						}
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
				const n = listeners.size;
				if (n === 1) {
					const first = listeners.values().next().value;
					if (first) first(event);
				} else if (n > 1) {
					for (const fn of [...listeners]) {
						fn(event);
					}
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

function getHostHardwareConcurrency(): number {
	return typeof navigator !== 'undefined' &&
		typeof navigator.hardwareConcurrency === 'number' &&
		navigator.hardwareConcurrency > 0
		? Math.floor(navigator.hardwareConcurrency)
		: 4;
}

export function defaultMaxWorkers(): number {
	const cores = getHostHardwareConcurrency();
	const deviceMemory =
		typeof navigator !== 'undefined'
			? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
			: undefined;
	if (
		typeof deviceMemory === 'number' &&
		deviceMemory > 0 &&
		deviceMemory <= 2
	) {
		return Math.min(2, Math.max(1, cores));
	}
	return Math.max(4, Math.min(32, cores));
}

export function defaultMaxIdleWorkers(): number {
	const cores = getHostHardwareConcurrency();
	return Math.min(4, Math.max(2, Math.floor(cores / 4)));
}

function defaultWorkerFactory(siteKey: string): PoolWorkerLike {
	// Lightweight in-process worker stub when no Worker script URL is provided.
	const listeners = new Set<(event: PoolWorkerMessageEvent) => void>();
	let terminated = false;
	return {
		postMessage(message: unknown, transfer?: Transferable[]): void {
			if (terminated) return;
			let ports: MessagePortLike[] = [];
			if (transfer) {
				for (let i = 0; i < transfer.length; i++) {
					const item = transfer[i];
					if (isPortLike(item)) {
						if (ports.length === 0) ports = [item];
						else ports.push(item);
					}
				}
			}
			const event: PoolWorkerMessageEvent = {
				siteKey,
				data: message,
				message,
				ports,
				transfer,
			};
			const n = listeners.size;
			if (n === 1) {
				const first = listeners.values().next().value;
				if (first) first(event);
			} else if (n > 1) {
				for (const fn of [...listeners]) {
					fn(event);
				}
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

const OPTS_NO_PORTS: WireEncodeOptions = { hasPorts: false };
const OPTS_HAS_PORTS: WireEncodeOptions = { hasPorts: true };

export class WorkerPool {
	static readonly extractSchemefulSite = extractSchemefulSite;

	readonly maxActiveWorkers: number;
	readonly maxIdleWorkers: number;
	readonly idleEvictMs: number;
	readonly freezeAfterMs: number;
	readonly strictSiteIsolation: boolean;

	private readonly workerFactory: (
		siteKey: string,
		options?: AcquireTabOptions,
	) => PoolWorkerLike;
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
	private readonly slotDeathListeners = new Map<
		string,
		(error: Error) => void
	>();
	private readonly standbyWorkers: PoolWorkerLike[] = [];
	private standbyTargetCount = 0;

	private spawnedWorkerCount = 0;
	private terminatedWorkerCount = 0;
	private disposedTabCount = 0;
	private disposed = false;
	private readonly unregisterOomReclaimer: () => void;

	constructor(options: WorkerPoolOptions | null = {}) {
		const opts = options ?? {};
		const rawMaxActive = opts.maxActiveWorkers ?? defaultMaxWorkers();
		this.maxActiveWorkers = Number.isFinite(rawMaxActive)
			? Math.max(1, Math.floor(rawMaxActive))
			: defaultMaxWorkers();
		const rawMaxIdle = opts.maxIdleWorkers ?? defaultMaxIdleWorkers();
		this.maxIdleWorkers = Number.isFinite(rawMaxIdle)
			? Math.max(0, Math.floor(rawMaxIdle))
			: defaultMaxIdleWorkers();
		const rawFreezeAfter = opts.freezeAfterMs ?? 30_000;
		this.freezeAfterMs = Number.isFinite(rawFreezeAfter)
			? Math.max(0, rawFreezeAfter)
			: 30_000;
		const rawIdleEvict = opts.idleEvictMs;
		this.idleEvictMs =
			rawIdleEvict !== undefined
				? Number.isFinite(rawIdleEvict)
					? Math.max(0, rawIdleEvict)
					: 0
				: this.freezeAfterMs > 0
					? Math.min(15_000, this.freezeAfterMs)
					: 0;
		this.strictSiteIsolation = opts.strictSiteIsolation === true;
		this.workerFactory = opts.workerFactory ?? defaultWorkerFactory;
		this.onStateChange = opts.onStateChange;
		this.unregisterOomReclaimer = registerWasmOomReclaimer(() => {
			this.evictIdleWorkers(0);
		});
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	get activeWorkerCount(): number {
		return this.slots.size;
	}

	get standbyWorkerCount(): number {
		return this.standbyWorkers.length;
	}

	/**
	 * Pre-spawns up to `count` standby workers into the internal queue so the
	 * next `acquire()` / slot creation claims a warm worker immediately without
	 * cold-spawn latency. Strictly respects `maxActiveWorkers` (active slots +
	 * standby workers never exceed `maxActiveWorkers`).
	 *
	 * Returns the number of standby workers newly spawned by this call.
	 */
	prewarm(count = 1): number {
		if (this.disposed) return 0;
		const requested = Number.isFinite(count)
			? Math.max(0, Math.floor(count))
			: 0;
		if (requested === 0) return 0;
		this.standbyTargetCount = Math.min(
			this.maxActiveWorkers,
			Math.max(this.standbyTargetCount, requested),
		);
		const available =
			this.maxActiveWorkers - (this.slots.size + this.standbyWorkers.length);
		const toSpawn = Math.min(requested, Math.max(0, available));
		let spawned = 0;
		for (let i = 0; i < toSpawn; i++) {
			const worker = this.workerFactory('about:blank', {
				isolation: 'site',
				dedicated: false,
				origin: 'null',
			});
			this.spawnedWorkerCount++;
			this.standbyWorkers.push(worker);
			spawned++;
		}
		return spawned;
	}

	get idleWorkerCount(): number {
		let count = 0;
		for (const slot of this.slots.values()) {
			if (this.isSlotIdle(slot)) count++;
		}
		return count;
	}

	get activeChannelCount(): number {
		return this.channels.size;
	}

	acquire(
		tabId: string,
		siteKey: string,
		options?: AcquireTabOptions,
	): WorkerTabHandle {
		if (this.disposed) {
			throw new Error('WorkerPool is disposed');
		}
		const existing = this.tabs.get(tabId);
		if (existing) {
			if (existing.slotId === null) {
				this.tabs.delete(tabId);
				this.slotDeathListeners.delete(tabId);
			} else {
				throw new Error(`WorkerPool tab '${tabId}' already exists`);
			}
		}

		const isolation: WorkerIsolationMode =
			options?.isolation === 'ad' ? 'ad' : 'site';
		const dedicated = isolation === 'ad' || options?.dedicated === true;
		const resolvedSiteKey = normalizeSiteKey(siteKey);
		const resolvedOrigin = options?.origin
			? extractOriginValue(options.origin)
			: extractOriginValue(siteKey);

		const record: TabRecord = {
			tabId,
			siteKey: resolvedSiteKey,
			origin: resolvedOrigin,
			isolation,
			dedicated,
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
			this.assignSlot(record, dedicated);
		} catch (err) {
			this.tabs.delete(tabId);
			throw err;
		}

		return this.createHandle(tabId);
	}

	getTabState(tabId: string): WorkerTabState | null {
		return this.tabs.get(tabId)?.state ?? null;
	}

	getSlotTabCount(tabId: string): number {
		const record = this.tabs.get(tabId);
		if (!record || record.slotId === null) return 0;
		return this.slots.get(record.slotId)?.tabs.size ?? 0;
	}

	getWorker(tabId: string): PoolWorkerLike | null {
		const record = this.tabs.get(tabId);
		if (!record || record.slotId === null) return null;
		return this.slots.get(record.slotId)?.worker ?? null;
	}

	/**
	 * Re-tags a virgin `about:blank` tab's exclusive worker slot to `nextSiteKey`
	 * in place without terminating and respawning the Web Worker thread.
	 * Returns `true` if the worker was reused, or `false` if the caller should
	 * perform a full cross-site migration (e.g. an existing slot for `nextSiteKey`
	 * is already warm or the slot is shared).
	 */
	retagVirginTab(
		tabId: string,
		nextSiteKey: string,
		nextOrigin?: string,
	): boolean {
		if (this.disposed) return false;
		const record = this.tabs.get(tabId);
		if (!record || record.state === 'DISPOSED' || record.slotId === null) {
			return false;
		}
		const slot = this.slots.get(record.slotId);
		if (!slot || slot.tabs.size !== 1) return false;
		const resolvedSiteKey = normalizeSiteKey(nextSiteKey);
		if (!slot.dedicated && slot.isolation !== 'ad') {
			const existingSlotId = this.siteToSlot.get(resolvedSiteKey);
			if (existingSlotId !== undefined && existingSlotId !== slot.id) {
				return false;
			}
		}
		const prevSiteKey = record.siteKey;
		if (this.siteToSlot.get(prevSiteKey) === slot.id) {
			this.siteToSlot.delete(prevSiteKey);
		}
		slot.siteKeys.delete(prevSiteKey);
		slot.siteKey = resolvedSiteKey;
		slot.siteKeys.add(resolvedSiteKey);
		if (!slot.dedicated && slot.isolation !== 'ad') {
			this.siteToSlot.set(resolvedSiteKey, slot.id);
		}
		record.siteKey = resolvedSiteKey;
		record.origin = nextOrigin
			? extractOriginValue(nextOrigin)
			: extractOriginValue(nextSiteKey);
		return true;
	}

	/**
	 * Registers a listener invoked if the worker slot hosting `tabId` is evicted
	 * due to a crash or hang, so sibling tabs sharing that slot reset cleanly.
	 */
	addSlotDeathListener(
		tabId: string,
		listener: (error: Error) => void,
	): () => void {
		this.slotDeathListeners.set(tabId, listener);
		return () => {
			if (this.slotDeathListeners.get(tabId) === listener) {
				this.slotDeathListeners.delete(tabId);
			}
		};
	}

	/**
	 * Terminates and evicts a crashed/unresponsive worker slot associated with
	 * `tabId` so future tabs/navigations never reuse a dead worker thread, and
	 * notifies sibling tabs sharing that slot.
	 */
	evictDeadSlot(tabId: string, error?: Error): boolean {
		const record = this.tabs.get(tabId);
		if (!record || record.slotId === null) return false;
		const slot = this.slots.get(record.slotId);
		if (!slot) {
			record.slotId = null;
			return false;
		}
		this.clearSlotIdleTimer(slot);
		try {
			slot.worker.terminate();
		} catch {
			// Ignore termination errors on an already-dead worker.
		}
		this.terminatedWorkerCount++;
		this.slots.delete(slot.id);
		for (const key of slot.siteKeys) {
			if (this.siteToSlot.get(key) === slot.id) {
				this.siteToSlot.delete(key);
			}
		}
		slot.siteKeys.clear();
		const memberTabIds = slot.tabs.size > 0 ? Array.from(slot.tabs) : [];
		if (memberTabIds.length > 0) {
			for (const memberTabId of memberTabIds) {
				const member = this.tabs.get(memberTabId);
				if (member && member.slotId === slot.id) {
					this.clearFreezeTimer(member);
					member.queuedMessages.length = 0;
					if (member.parentTabId !== null) {
						const parent = this.tabs.get(member.parentTabId);
						if (parent) {
							parent.children.delete(memberTabId);
						}
					}
					if (member.channels.size > 0) {
						for (const channelId of member.channels) {
							this.disconnectChannel(channelId);
						}
						member.channels.clear();
					}
					member.slotId = null;
					member.state = 'DISPOSED';
					this.tabs.delete(memberTabId);
					this.disposedTabCount++;
				}
			}
			slot.tabs.clear();
		}
		const crashError =
			error ?? new Error('Shared worker slot crashed or became unresponsive');
		for (const memberTabId of memberTabIds) {
			const listener = this.slotDeathListeners.get(memberTabId);
			this.slotDeathListeners.delete(memberTabId);
			if (memberTabId === tabId) continue;
			if (listener) {
				try {
					listener(crashError);
				} catch {
					// Isolate sibling crash listener errors.
				}
			}
		}
		return true;
	}

	postWireFrame(
		tabId: string,
		opcode: WireOpcode,
		payload?: unknown,
		ports?: MessagePortLike[],
		opts?: WireEncodeOptions,
	): boolean {
		const hasPorts = Boolean(ports && ports.length > 0);
		const buf = encodeWireFrame(
			opcode,
			payload,
			opts ? { ...opts, hasPorts } : hasPorts ? OPTS_HAS_PORTS : OPTS_NO_PORTS,
		);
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
			originA: recA.origin,
			originB: recB.origin,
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
				tabId: tabIdA,
				peerTabId: tabIdB,
				peerOrigin: recB.origin,
				channelId,
			},
			[port1],
		);
		this.postWireFrame(
			tabIdB,
			WIRE_OP.PORT_CONNECT,
			{
				tabId: tabIdB,
				peerTabId: tabIdA,
				peerOrigin: recA.origin,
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
						tabId: record.tabIdA,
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
						tabId: record.tabIdB,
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

		const resolvedChildOrigin = extractOriginValue(childOrigin);
		const childSiteKey = options?.siteKey
			? normalizeSiteKey(options.siteKey)
			: normalizeSiteKey(childOrigin);
		const isolation: WorkerIsolationMode =
			options?.isolation === 'ad'
				? 'ad'
				: options?.isolation === 'site'
					? 'site'
					: parent.isolation;
		const dedicated =
			isolation === 'ad' ||
			options?.dedicated === true ||
			parent.dedicated === true;
		const sameOrigin = resolvedChildOrigin === parent.origin;
		const sameSite = childSiteKey === parent.siteKey;
		const shouldShare =
			options?.shareParentWorker === true ||
			(!dedicated &&
				(sameOrigin
					? options?.sameOriginShare !== false
					: sameSite && options?.sameSiteShare === true));

		if (shouldShare) {
			const parentSlot =
				parent.slotId !== null ? this.slots.get(parent.slotId) : undefined;
			const childRecord: TabRecord = {
				tabId: childTabId,
				siteKey: childSiteKey,
				origin: resolvedChildOrigin,
				isolation,
				dedicated: false,
				state: parentSlot ? 'ACTIVE' : 'FROZEN',
				slotId: parentSlot ? parentSlot.id : null,
				lastActiveAt: Date.now(),
				freezeTimer: null,
				queuedMessages: [],
				channels: new Set(),
				parentTabId,
				children: new Set(),
				childMeta: {
					sameOrigin,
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

		const forceNewSlot =
			dedicated ||
			(sameOrigin && options?.sameOriginShare === false) ||
			(sameSite && options?.sameSiteShare === false);
		if (forceNewSlot) {
			const childRecord: TabRecord = {
				tabId: childTabId,
				siteKey: childSiteKey,
				origin: resolvedChildOrigin,
				isolation,
				dedicated,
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
			this.acquire(childTabId, childOrigin, {
				isolation,
				dedicated,
				origin: resolvedChildOrigin,
			});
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
			if (record.origin !== origin && record.siteKey !== origin) continue;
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
			this.assignSlot(record, record.dedicated);
		} else {
			const slot = this.slots.get(record.slotId);
			if (slot) this.clearSlotIdleTimer(slot);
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
					try {
						slot.worker.postMessage(item.message, item.transfer);
					} catch {
						// Drop unsendable queued message if worker terminated or buffer detached.
					}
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

		if (record.slotId !== null) {
			const slot = this.slots.get(record.slotId);
			if (slot && this.isSlotIdle(slot)) {
				slot.idleSince = Date.now();
				this.scheduleSlotIdleEviction(slot);
				this.evictIdleWorkers(this.maxIdleWorkers);
			}
		}
	}

	/**
	 * Immediately freezes and terminates idle (all-background) worker slots
	 * beyond `maxToKeep` (default: 0, releasing all idle WASM virtual address
	 * space). Returns the number of workers evicted.
	 */
	evictIdleWorkers(maxToKeep = 0): number {
		if (this.disposed) return 0;
		const keep = Number.isFinite(maxToKeep)
			? Math.max(0, Math.floor(maxToKeep))
			: 0;
		const idleSlots: Array<{ slot: WorkerSlot; activity: number }> = [];
		for (const slot of this.slots.values()) {
			if (!this.isSlotIdle(slot)) continue;
			let latest = slot.idleSince ?? 0;
			for (const tabId of slot.tabs) {
				const tab = this.tabs.get(tabId);
				if (tab && tab.lastActiveAt > latest) latest = tab.lastActiveAt;
			}
			idleSlots.push({ slot, activity: latest });
		}
		let evicted = 0;
		if (keep === 0 && this.standbyWorkers.length > 0) {
			for (const worker of this.standbyWorkers.splice(
				0,
				this.standbyWorkers.length,
			)) {
				try {
					worker.terminate();
				} catch {
					// Ignore termination errors on standby workers.
				}
				this.terminatedWorkerCount++;
				evicted++;
			}
		}
		if (idleSlots.length <= keep) return evicted;
		if (idleSlots.length > 1) {
			let sorted = true;
			let prev = idleSlots[0].activity;
			for (let i = 1; i < idleSlots.length; i++) {
				const cur = idleSlots[i].activity;
				if (cur < prev) {
					sorted = false;
					break;
				}
				prev = cur;
			}
			if (!sorted) idleSlots.sort((a, b) => a.activity - b.activity);
		}
		const toEvict = idleSlots.length - keep;
		for (let i = 0; i < toEvict; i++) {
			const { slot } = idleSlots[i];
			if (!this.slots.has(slot.id)) continue;
			this.clearSlotIdleTimer(slot);
			const tabCount = slot.tabs.size;
			if (tabCount === 0) {
				try {
					slot.worker.terminate();
				} catch {
					// Ignore termination errors on idle workers.
				}
				this.terminatedWorkerCount++;
				this.slots.delete(slot.id);
				for (const key of slot.siteKeys) {
					if (this.siteToSlot.get(key) === slot.id) {
						this.siteToSlot.delete(key);
					}
				}
				slot.siteKeys.clear();
				evicted++;
			} else if (tabCount === 1) {
				const before = this.terminatedWorkerCount;
				this.freeze(slot.tabs.values().next().value!);
				if (this.terminatedWorkerCount > before) evicted++;
			} else {
				const before = this.terminatedWorkerCount;
				const tabIds = Array.from(slot.tabs);
				for (let j = 0; j < tabIds.length; j++) {
					this.freeze(tabIds[j]);
				}
				if (this.terminatedWorkerCount > before) evicted++;
			}
		}
		return evicted;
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
		const childCount = record.children.size;
		if (childCount === 1) {
			const childId = record.children.values().next().value!;
			record.children.clear();
			this.release(childId);
		} else if (childCount > 1) {
			const children = Array.from(record.children);
			record.children.clear();
			for (let i = 0; i < children.length; i++) {
				this.release(children[i]);
			}
		}

		// Detach from parent's child set if this tab is a child frame.
		if (record.parentTabId !== null) {
			const parent = this.tabs.get(record.parentTabId);
			if (parent) {
				parent.children.delete(tabId);
			}
		}

		// Automatically close and detach all channels connected to this tab.
		const channelCount = record.channels.size;
		if (channelCount === 1) {
			const channelId = record.channels.values().next().value!;
			record.channels.clear();
			this.disconnectChannel(channelId);
		} else if (channelCount > 1) {
			const channels = Array.from(record.channels);
			record.channels.clear();
			for (let i = 0; i < channels.length; i++) {
				this.disconnectChannel(channels[i]);
			}
		}

		this.clearFreezeTimer(record);
		const prev = record.state;
		record.state = 'DISPOSED';
		record.queuedMessages.length = 0;
		this.detachFromSlot(record);
		this.slotDeathListeners.delete(tabId);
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
		try {
			slot.worker.postMessage(message, transfer);
			return true;
		} catch {
			return false;
		}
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
			standbyWorkers: this.standbyWorkers.length,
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
		this.standbyTargetCount = 0;
		this.unregisterOomReclaimer();
		if (this.channels.size > 0) {
			for (const channelId of this.channels.keys()) {
				this.disconnectChannel(channelId);
			}
		}
		if (this.tabs.size > 0) {
			for (const tabId of this.tabs.keys()) {
				this.release(tabId);
			}
		}
		for (const slot of this.slots.values()) {
			this.clearSlotIdleTimer(slot);
			try {
				slot.worker.terminate();
			} catch {
				// Ignore termination errors during dispose.
			}
			this.terminatedWorkerCount++;
		}
		for (const worker of this.standbyWorkers.splice(
			0,
			this.standbyWorkers.length,
		)) {
			try {
				worker.terminate();
			} catch {
				// Ignore termination errors on standby workers.
			}
			this.terminatedWorkerCount++;
		}
		this.slots.clear();
		this.siteToSlot.clear();
		this.channels.clear();
		this.slotDeathListeners.clear();
	}

	private assignSlot(record: TabRecord, forceNewSlot = false): void {
		const isDedicated =
			forceNewSlot || record.dedicated || record.isolation === 'ad';
		// Reuse existing SiteInstance worker for the same siteKey (Chromium SiteInstance model).
		if (!isDedicated) {
			const existingSlotId = this.siteToSlot.get(record.siteKey);
			if (existingSlotId !== undefined) {
				const slot = this.slots.get(existingSlotId);
				if (slot && !slot.dedicated && slot.isolation !== 'ad') {
					this.clearSlotIdleTimer(slot);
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

		// If still at capacity (all workers have ACTIVE tabs): dedicated ad/isolated
		// workers never share browsing threads and spawn their own worker; otherwise
		// under strictSiteIsolation refuse cross-site multiplexing or multiplex onto
		// the least-loaded non-dedicated browsing worker.
		if (!isDedicated && this.slots.size >= this.maxActiveWorkers) {
			if (this.strictSiteIsolation) {
				throw new Error(
					`WorkerPool capacity (${this.maxActiveWorkers}) reached under strictSiteIsolation for site '${record.siteKey}'`,
				);
			}
			let leastLoaded: WorkerSlot | null = null;
			for (const slot of this.slots.values()) {
				if (slot.dedicated || slot.isolation === 'ad') continue;
				if (!leastLoaded || slot.tabs.size < leastLoaded.tabs.size) {
					leastLoaded = slot;
				}
			}
			if (leastLoaded) {
				this.clearSlotIdleTimer(leastLoaded);
				leastLoaded.tabs.add(record.tabId);
				leastLoaded.siteKeys.add(record.siteKey);
				record.slotId = leastLoaded.id;
				this.siteToSlot.set(record.siteKey, leastLoaded.id);
				return;
			}
		}

		const id = this.nextSlotId++;
		const claimedStandby =
			this.standbyWorkers.length === 1
				? this.standbyWorkers.pop()
				: this.standbyWorkers.shift();
		let worker: PoolWorkerLike;
		if (claimedStandby) {
			worker = claimedStandby;
			this.scheduleStandbyReplenish();
		} else {
			worker = this.workerFactory(record.siteKey, {
				isolation: record.isolation,
				dedicated: isDedicated,
				origin: record.origin,
			});
			this.spawnedWorkerCount++;
		}
		const slot: WorkerSlot = {
			id,
			siteKey: record.siteKey,
			siteKeys: new Set([record.siteKey]),
			dedicated: isDedicated,
			isolation: record.isolation,
			worker,
			tabs: new Set([record.tabId]),
			idleSince: null,
			idleTimer: null,
		};
		this.slots.set(id, slot);
		if (!isDedicated) {
			this.siteToSlot.set(record.siteKey, id);
		}
		record.slotId = id;
	}

	private scheduleStandbyReplenish(): void {
		if (
			this.disposed ||
			this.standbyTargetCount <= 0 ||
			this.standbyWorkers.length >= this.standbyTargetCount ||
			this.activeWorkerCount + this.standbyWorkers.length >=
				this.maxActiveWorkers
		) {
			return;
		}
		queueMicrotask(() => {
			if (
				this.disposed ||
				this.standbyTargetCount <= 0 ||
				this.standbyWorkers.length >= this.standbyTargetCount ||
				this.activeWorkerCount + this.standbyWorkers.length >=
					this.maxActiveWorkers
			) {
				return;
			}
			const worker = this.workerFactory('about:blank', {
				isolation: 'site',
				dedicated: false,
				origin: 'null',
			});
			this.spawnedWorkerCount++;
			this.standbyWorkers.push(worker);
		});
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
		for (const tabId of candidateSlot.tabs) {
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
			this.clearSlotIdleTimer(slot);
			try {
				slot.worker.terminate();
			} catch {
				// Ignore termination errors when detaching the last tab.
			}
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

	private isSlotIdle(slot: WorkerSlot): boolean {
		for (const tabId of slot.tabs) {
			const tab = this.tabs.get(tabId);
			if (tab && tab.state === 'ACTIVE') return false;
		}
		return true;
	}

	private clearSlotIdleTimer(slot: WorkerSlot): void {
		slot.idleSince = null;
		if (slot.idleTimer !== null) {
			clearTimeout(slot.idleTimer);
			slot.idleTimer = null;
		}
	}

	private scheduleSlotIdleEviction(slot: WorkerSlot): void {
		if (this.idleEvictMs <= 0) return;
		if (slot.idleTimer !== null) {
			clearTimeout(slot.idleTimer);
			slot.idleTimer = null;
		}
		slot.idleTimer = setTimeout(() => {
			slot.idleTimer = null;
			if (!this.disposed && this.slots.has(slot.id) && this.isSlotIdle(slot)) {
				for (const tabId of slot.tabs) {
					this.freeze(tabId);
				}
			}
		}, this.idleEvictMs);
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
			get origin(): string {
				return tabs.get(tabId)?.origin ?? '';
			},
			get isolation(): WorkerIsolationMode {
				return tabs.get(tabId)?.isolation ?? 'site';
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
		const origin = initial?.origin ?? '';
		const siteKey = initial?.siteKey ?? '';
		const isolation = initial?.isolation ?? 'site';
		const sameOrigin = initial?.childMeta?.sameOrigin ?? false;
		const sharedWorker = initial?.childMeta?.sharedWorker ?? false;

		return {
			get tabId(): string {
				return tabId;
			},
			get siteKey(): string {
				return tabs.get(tabId)?.siteKey ?? siteKey;
			},
			get isolation(): WorkerIsolationMode {
				return tabs.get(tabId)?.isolation ?? isolation;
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
