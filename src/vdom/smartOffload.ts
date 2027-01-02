import type { StateHydratePayload } from './EdgeBundleClient';

interface NodeVmLike {
	createContext(sandbox: Record<string, unknown>): Record<string, unknown>;
	runInContext(
		code: string,
		context: Record<string, unknown>,
		options?: { filename?: string; timeout?: number },
	): unknown;
}

function getNodeVm(): NodeVmLike {
	const proc = (
		globalThis as {
			process?: { getBuiltinModule?: (name: string) => unknown };
		}
	).process;
	const mod =
		typeof proc?.getBuiltinModule === 'function'
			? (proc.getBuiltinModule('node:vm') as NodeVmLike | undefined)
			: undefined;
	if (!mod) {
		throw new Error('ServerWorkerHost requires Node.js node:vm');
	}
	return mod;
}

export interface RafDetectionResult {
	triggered: boolean;
	frameCount: number;
	windowMs: number;
	durationMs: number;
}

interface RafTabState {
	timestamps: number[];
	streakStartMs: number;
	lastRafMs: number;
}

/**
 * Tracks guest `requestAnimationFrame` calls per tab inside a sliding time
 * window and triggers execution migration at most once per tab per navigation
 * only when frames run consistently for at least `minDurationMs`.
 */
export class RafLoopDetector {
	private readonly windowMs: number;
	private readonly threshold: number;
	private readonly minDurationMs: number;
	private readonly maxGapMs: number;
	private readonly states = new Map<string, RafTabState>();
	private readonly triggeredTabs = new Set<string>();

	constructor(
		windowMs = 1500,
		threshold = 20,
		minDurationMs = windowMs >= 1000 ? 1000 : 0,
		maxGapMs = 250,
	) {
		this.windowMs = Number.isFinite(windowMs) ? Math.max(1, windowMs) : 1500;
		this.threshold = Number.isFinite(threshold) ? Math.max(1, threshold) : 20;
		this.minDurationMs = Number.isFinite(minDurationMs)
			? Math.max(0, minDurationMs)
			: 0;
		this.maxGapMs = Number.isFinite(maxGapMs) ? Math.max(1, maxGapMs) : 250;
	}

	recordRaf(tabId: string, now = Date.now()): RafDetectionResult {
		let state = this.states.get(tabId);
		if (!state) {
			state = { timestamps: [], streakStartMs: 0, lastRafMs: 0 };
			this.states.set(tabId, state);
		}
		if (state.lastRafMs > 0 && now - state.lastRafMs > this.maxGapMs) {
			state.timestamps.length = 0;
			state.streakStartMs = now;
		}
		if (state.streakStartMs === 0) {
			state.streakStartMs = now;
		}
		state.lastRafMs = now;
		state.timestamps.push(now);
		const cutoff = now - this.windowMs;
		const ts = state.timestamps;
		let drop = 0;
		while (drop < ts.length && ts[drop] < cutoff) drop++;
		if (drop > 0) ts.splice(0, drop);
		const frameCount = state.timestamps.length;
		const durationMs = Math.max(0, now - state.streakStartMs);
		if (
			frameCount >= this.threshold &&
			durationMs >= this.minDurationMs &&
			!this.triggeredTabs.has(tabId)
		) {
			this.triggeredTabs.add(tabId);
			return {
				triggered: true,
				frameCount,
				windowMs: this.windowMs,
				durationMs,
			};
		}
		return {
			triggered: false,
			frameCount,
			windowMs: this.windowMs,
			durationMs,
		};
	}

	reset(tabId: string): void {
		this.states.delete(tabId);
		this.triggeredTabs.delete(tabId);
	}

	clear(): void {
		this.states.clear();
		this.triggeredTabs.clear();
	}
}

export interface ActiveServerWorkerInfo {
	workerId: string;
	url: string;
	kind: 'worker' | 'service-worker';
}

export interface ExecutionMigrationSnapshot {
	url: string;
	reason: string;
	html: string;
	state: StateHydratePayload;
	cookies: string;
	localStorage: Record<string, string>;
	sessionStorage: Record<string, string>;
	executedScripts: string[];
	activeWorkers: ActiveServerWorkerInfo[];
}

export interface ServerWorkerMessageEvent {
	workerId: string;
	kind: 'worker' | 'service-worker';
	data: unknown;
}

export interface ServerWorkerErrorEvent {
	workerId: string;
	kind: 'worker' | 'service-worker';
	error: string;
}

interface WorkerEntry {
	workerId: string;
	url: string;
	kind: 'worker' | 'service-worker';
	terminated: boolean;
	timeouts: Set<ReturnType<typeof setTimeout>>;
	intervals: Set<ReturnType<typeof setInterval>>;
	dispatchIncoming: (data: unknown) => void;
	cleanup: () => void;
}

const PLAIN_CLONE_FALLBACK = Symbol('plain-clone-fallback');

function clonePlain(
	value: unknown,
	depth: number,
	seen: Set<object> | null,
): unknown {
	if (depth > 16) return PLAIN_CLONE_FALLBACK;
	if (
		value === null ||
		value === undefined ||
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
			const c = clonePlain(elem, depth + 1, visited);
			if (c === PLAIN_CLONE_FALLBACK) return PLAIN_CLONE_FALLBACK;
			out[i] = c;
		}
		return out;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype) {
		return PLAIN_CLONE_FALLBACK;
	}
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
		const c = clonePlain(prop, depth + 1, visited);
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

function safeCloneData(data: unknown): unknown {
	const fast = clonePlain(data, 0, null);
	if (fast !== PLAIN_CLONE_FALLBACK) return fast;
	try {
		return structuredClone(data);
	} catch {
		return data;
	}
}

function formatError(err: unknown): string {
	if (typeof err === 'object' && err !== null) {
		const rec = err as { message?: unknown; name?: unknown };
		if (typeof rec.message === 'string' && rec.message.length > 0) {
			return rec.message;
		}
		if (typeof rec.name === 'string' && rec.name.length > 0) {
			return rec.name;
		}
	}
	return String(err);
}

/**
 * Executes real guest `Worker` and `ServiceWorker` scripts inside isolated
 * Node `vm` contexts on the server for a remote session.
 */
export class ServerWorkerHost {
	private readonly onMessage: (ev: ServerWorkerMessageEvent) => void;
	private readonly onError?: (ev: ServerWorkerErrorEvent) => void;
	private readonly fetchImpl: typeof fetch;
	private readonly workers = new Map<string, WorkerEntry>();

	constructor(
		onMessage: (ev: ServerWorkerMessageEvent) => void,
		onError?: (ev: ServerWorkerErrorEvent) => void,
		fetchImpl?: typeof fetch,
	) {
		this.onMessage = onMessage;
		this.onError = onError;
		this.fetchImpl = fetchImpl ?? globalThis.fetch;
	}

	spawnWorker(
		workerId: string,
		url: string,
		code: string,
		kind: 'worker' | 'service-worker',
	): void {
		if (!workerId) return;
		this.terminateWorker(workerId);

		const timeouts = new Set<ReturnType<typeof setTimeout>>();
		const intervals = new Set<ReturnType<typeof setInterval>>();
		const listeners = new Map<string, Set<(ev: unknown) => void>>();
		let onMessageHandler: ((ev: { data: unknown }) => void) | null = null;
		let onErrorHandler: ((ev: unknown) => void) | null = null;

		const entry: WorkerEntry = {
			workerId,
			url,
			kind,
			terminated: false,
			timeouts,
			intervals,
			dispatchIncoming: () => {},
			cleanup: () => {},
		};

		const reportError = (err: unknown): void => {
			if (entry.terminated) return;
			const errorText = formatError(err);
			if (onErrorHandler) {
				try {
					onErrorHandler({ message: errorText, error: err });
				} catch {
					// Ignore errors thrown from guest onerror handler.
				}
			}
			this.onError?.({ workerId, kind, error: errorText });
		};

		const dispatchEvent = (type: string, event: unknown): void => {
			if (entry.terminated) return;
			const set = listeners.get(type);
			if (!set || set.size === 0) return;
			const snapshot = new Array<(event: unknown) => void>(set.size);
			let idx = 0;
			for (const listener of set) {
				snapshot[idx++] = listener;
			}
			for (let i = 0; i < snapshot.length; i++) {
				try {
					snapshot[i](event);
				} catch (err) {
					reportError(err);
				}
			}
		};

		const addEventListener = (
			type: string,
			listener: ((ev: unknown) => void) | null | undefined,
		): void => {
			if (typeof listener !== 'function') return;
			let set = listeners.get(type);
			if (!set) {
				set = new Set();
				listeners.set(type, set);
			}
			set.add(listener);
		};

		const removeEventListener = (
			type: string,
			listener: ((ev: unknown) => void) | null | undefined,
		): void => {
			if (typeof listener !== 'function') return;
			listeners.get(type)?.delete(listener);
		};

		const postMessage = (data: unknown): void => {
			if (entry.terminated) return;
			this.onMessage({ workerId, kind, data: safeCloneData(data) });
		};

		const close = (): void => {
			this.terminateWorker(workerId);
		};

		const scopedSetTimeout = (
			fn: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		): ReturnType<typeof setTimeout> => {
			const handle = setTimeout(
				() => {
					timeouts.delete(handle);
					if (entry.terminated) return;
					try {
						if (typeof fn === 'function') fn(...args);
					} catch (err) {
						reportError(err);
					}
				},
				Number.isFinite(delay)
					? Math.min(0x7fffffff, Math.max(0, Number(delay)))
					: 0,
			);
			timeouts.add(handle);
			return handle;
		};

		const scopedClearTimeout = (
			handle?: ReturnType<typeof setTimeout>,
		): void => {
			if (handle === undefined) return;
			timeouts.delete(handle);
			clearTimeout(handle);
		};

		const scopedSetInterval = (
			fn: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		): ReturnType<typeof setInterval> => {
			const handle = setInterval(
				() => {
					if (entry.terminated) {
						clearInterval(handle);
						intervals.delete(handle);
						return;
					}
					try {
						if (typeof fn === 'function') fn(...args);
					} catch (err) {
						reportError(err);
					}
				},
				Number.isFinite(delay)
					? Math.min(0x7fffffff, Math.max(0, Number(delay)))
					: 0,
			);
			intervals.add(handle);
			return handle;
		};

		const scopedClearInterval = (
			handle?: ReturnType<typeof setInterval>,
		): void => {
			if (handle === undefined) return;
			intervals.delete(handle);
			clearInterval(handle);
		};

		const scopedFetch: typeof fetch = (input, init) => {
			let resolvedInput: RequestInfo | URL = input;
			if (typeof input === 'string' && url) {
				let fast: string | null = null;
				const iLen = input.length;
				if (
					(input.startsWith('https://') && iLen > 8) ||
					(input.startsWith('http://') && iLen > 7)
				) {
					const hostStart = input.charCodeAt(4) === 115 ? 8 : 7;
					let i = hostStart;
					let ok = true;
					let lastDot = -1;
					while (i < iLen) {
						const c = input.charCodeAt(i);
						if (c === 47 || c === 63 || c === 35) break;
						if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45) {
							i++;
						} else if (c === 46) {
							if (i === hostStart || lastDot === i - 1) {
								ok = false;
								break;
							}
							lastDot = i;
							i++;
						} else {
							ok = false;
							break;
						}
					}
					if (ok && i > hostStart && lastDot !== i - 1) {
						const lastStart = lastDot === -1 ? hostStart : lastDot + 1;
						const lc = input.charCodeAt(lastStart);
						if (lc < 48 || lc > 57) {
							if (i === iLen) {
								fast = input + '/';
							} else {
								let pathOk = true;
								let prevSlash = false;
								let hasDotSeg = false;
								const pStart = i;
								if (input.charCodeAt(i) === 47) {
									for (let j = i; j < iLen; j++) {
										const c = input.charCodeAt(j);
										if (
											c <= 32 ||
											c >= 127 ||
											c === 37 ||
											c === 92 ||
											c === 60 ||
											c === 62 ||
											c === 34 ||
											c === 39 ||
											c === 96 ||
											c === 94 ||
											c === 123 ||
											c === 125 ||
											c === 124
										) {
											pathOk = false;
											break;
										}
										if (c === 63 || c === 35) break;
										if (c === 46 && prevSlash) {
											const n1 = j + 1 < iLen ? input.charCodeAt(j + 1) : 0;
											const n2 = j + 2 < iLen ? input.charCodeAt(j + 2) : 0;
											if (
												n1 === 0 ||
												n1 === 47 ||
												n1 === 63 ||
												n1 === 35 ||
												(n1 === 46 &&
													(n2 === 0 || n2 === 47 || n2 === 63 || n2 === 35))
											) {
												hasDotSeg = true;
												break;
											}
										}
										prevSlash = c === 47;
									}
									if (pathOk && !hasDotSeg && iLen > pStart) {
										fast = input;
									}
								}
							}
						}
					}
				}
				if (fast !== null) {
					resolvedInput = fast;
				} else {
					try {
						resolvedInput = new URL(input, url).href;
					} catch {
						resolvedInput = input;
					}
				}
			}
			return this.fetchImpl(resolvedInput, init);
		};

		let parsedLocation: Record<string, string> | undefined;
		try {
			const u = new URL(url);
			parsedLocation = {
				href: u.href,
				origin: u.origin,
				protocol: u.protocol,
				host: u.host,
				hostname: u.hostname,
				port: u.port,
				pathname: u.pathname,
				search: u.search,
				hash: u.hash,
			};
		} catch {
			parsedLocation = undefined;
		}

		const sandbox: Record<string, unknown> = {
			postMessage,
			close,
			console: globalThis.console,
			setTimeout: scopedSetTimeout,
			setInterval: scopedSetInterval,
			clearTimeout: scopedClearTimeout,
			clearInterval: scopedClearInterval,
			fetch: scopedFetch,
			atob: globalThis.atob.bind(globalThis),
			btoa: globalThis.btoa.bind(globalThis),
			TextEncoder: globalThis.TextEncoder,
			TextDecoder: globalThis.TextDecoder,
			URL: globalThis.URL,
			URLSearchParams: globalThis.URLSearchParams,
			addEventListener,
			removeEventListener,
			dispatchEvent,
		};
		if (parsedLocation) sandbox.location = parsedLocation;

		Object.defineProperty(sandbox, 'onmessage', {
			get: () => onMessageHandler,
			set: (fn: unknown) => {
				onMessageHandler =
					typeof fn === 'function'
						? (fn as (ev: { data: unknown }) => void)
						: null;
			},
			enumerable: true,
			configurable: true,
		});

		Object.defineProperty(sandbox, 'onerror', {
			get: () => onErrorHandler,
			set: (fn: unknown) => {
				onErrorHandler =
					typeof fn === 'function' ? (fn as (ev: unknown) => void) : null;
			},
			enumerable: true,
			configurable: true,
		});

		sandbox.self = sandbox;
		sandbox.globalThis = sandbox;

		const vm = getNodeVm();
		const context = vm.createContext(sandbox);

		entry.dispatchIncoming = (data: unknown) => {
			if (entry.terminated) return;
			const ev = {
				type: 'message',
				data: safeCloneData(data),
				origin: parsedLocation?.origin ?? '',
				source: null,
			};
			if (onMessageHandler) {
				try {
					onMessageHandler(ev);
				} catch (err) {
					reportError(err);
				}
			}
			dispatchEvent('message', ev);
		};

		entry.cleanup = () => {
			entry.terminated = true;
			for (const t of timeouts) {
				clearTimeout(t);
			}
			timeouts.clear();
			for (const i of intervals) {
				clearInterval(i);
			}
			intervals.clear();
			listeners.clear();
			onMessageHandler = null;
			onErrorHandler = null;
		};

		this.workers.set(workerId, entry);

		try {
			vm.runInContext(code, context, {
				filename: url || `${kind}:${workerId}`,
			});
		} catch (err) {
			reportError(err);
		}
	}

	postToWorker(workerId: string, data: unknown): boolean {
		const entry = this.workers.get(workerId);
		if (!entry || entry.terminated) return false;
		entry.dispatchIncoming(data);
		return true;
	}

	terminateWorker(workerId: string): boolean {
		const entry = this.workers.get(workerId);
		if (!entry) return false;
		this.workers.delete(workerId);
		entry.cleanup();
		return true;
	}

	listActive(): ActiveServerWorkerInfo[] {
		const out: ActiveServerWorkerInfo[] = [];
		for (const entry of this.workers.values()) {
			if (entry.terminated) continue;
			out.push({
				workerId: entry.workerId,
				url: entry.url,
				kind: entry.kind,
			});
		}
		return out;
	}

	dispose(): void {
		for (const entry of this.workers.values()) {
			entry.cleanup();
		}
		this.workers.clear();
	}
}
