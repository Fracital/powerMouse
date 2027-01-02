import { encodeWireFrame, WIRE_OP, type WireOpcode } from './WireProtocol';
import type { PoolWorkerLike, PoolWorkerMessageEvent } from './WorkerPool';

function isValidWireOpcode(op: number): boolean {
	return ((op | 0) === op && op >= 0x01 && op <= 0x1c) || op === 0x7f;
}

function containsBinaryData(value: unknown, depth = 0): boolean {
	if (depth > 8 || !value || typeof value !== 'object') return false;
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
		return true;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (containsBinaryData(value[i], depth + 1)) return true;
		}
		return false;
	}
	const obj = value as Record<string, unknown>;
	for (const key in obj) {
		if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
		if (containsBinaryData(obj[key], depth + 1)) return true;
	}
	return false;
}

function resolveWireOpcode(obj: Record<string, unknown>): WireOpcode {
	if (typeof obj.opcode === 'number' && isValidWireOpcode(obj.opcode)) {
		return obj.opcode as WireOpcode;
	}
	if (obj.type === 'WS_EVENT') {
		return WIRE_OP.WS_EVENT;
	}
	return WIRE_OP.CUSTOM;
}

const REMOTE_SESSION_STORAGE_KEY = 'stomp-remote-session-id';
const SESSION_ID_NONCE = Math.random().toString(36).slice(2, 10);
let sessionIdSeq = 0;
let fallbackSessionId: string | null = null;

function generateSessionId(): string {
	try {
		if (
			typeof crypto !== 'undefined' &&
			typeof crypto.randomUUID === 'function'
		) {
			return crypto.randomUUID();
		}
	} catch {
		// fall back to counter nonce
	}
	return `rw-${SESSION_ID_NONCE}-${(++sessionIdSeq).toString(36)}`;
}

function isValidRemoteSessionId(value: string): boolean {
	const len = value.length;
	if (len < 4 || len > 128) return false;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (!(
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 46 ||
			c === 95 ||
			c === 45
		)) {
			return false;
		}
	}
	return true;
}

/**
 * Returns the persistent Remote Worker session id stored in `localStorage`
 * (or an in-memory fallback when storage is unavailable).
 */
export function getRemoteSessionId(): string {
	try {
		if (typeof localStorage !== 'undefined') {
			const existing = localStorage.getItem(REMOTE_SESSION_STORAGE_KEY);
			if (existing && isValidRemoteSessionId(existing)) {
				return existing;
			}
			const created = generateSessionId();
			localStorage.setItem(REMOTE_SESSION_STORAGE_KEY, created);
			return created;
		}
	} catch {
		// storage blocked or unavailable
	}
	if (!fallbackSessionId) {
		fallbackSessionId = generateSessionId();
	}
	return fallbackSessionId;
}

function buildRemoteWsUrl(baseUrl: string, sessionId: string): string {
	try {
		const baseHref =
			typeof location !== 'undefined' ? location.href : 'http://127.0.0.1/';
		const parsed = new URL(baseUrl, baseHref);
		if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
		else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
		if (!parsed.searchParams.has('session')) {
			parsed.searchParams.set('session', sessionId);
		}
		return parsed.href;
	} catch {
		const sep = baseUrl.includes('?') ? '&' : '?';
		return `${baseUrl}${sep}session=${encodeURIComponent(sessionId)}`;
	}
}

export interface RemoteWorkerClientOptions {
	sessionId?: string;
	WebSocketImpl?: typeof WebSocket;
}

/**
 * `PoolWorkerLike` adapter that runs `VdomWorkerRuntime` on a remote server
 * over a binary WebSocket (for example `/_rw` through holyWisp) while keeping
 * `ShadowFrame`'s `WireProtocol` contract identical to a local Web Worker.
 */
export class RemoteWorkerClient implements PoolWorkerLike {
	readonly sessionId: string;
	readonly url: string;
	private readonly ws: WebSocket;
	private readonly pending: Array<ArrayBuffer | ArrayBufferView | string> = [];
	private readonly messageListeners = new Set<
		(ev: PoolWorkerMessageEvent) => void
	>();
	private readonly errorListeners = new Set<(ev: Event) => void>();
	private closed = false;
	onmessage: ((ev: PoolWorkerMessageEvent) => void) | null = null;
	onerror: ((ev: Event) => void) | null = null;

	get isAlive(): boolean {
		return (
			!this.closed && (this.ws.readyState === 0 || this.ws.readyState === 1)
		);
	}

	constructor(
		remoteWorkerUrl: string,
		options: RemoteWorkerClientOptions = {},
	) {
		this.sessionId = options.sessionId || getRemoteSessionId();
		this.url = buildRemoteWsUrl(remoteWorkerUrl, this.sessionId);
		const WS = options.WebSocketImpl ?? WebSocket;
		this.ws = new WS(this.url);
		this.ws.binaryType = 'arraybuffer';
		const openState = typeof WS.OPEN === 'number' ? WS.OPEN : 1;
		this.ws.addEventListener('open', () => {
			if (this.closed) {
				try {
					this.ws.close(1000, 'disposed');
				} catch {
					// already closed
				}
				return;
			}
			let head = 0;
			while (head < this.pending.length && this.ws.readyState === openState) {
				const frame = this.pending[head++];
				try {
					this.ws.send(frame as ArrayBufferLike | ArrayBufferView | string);
				} catch {
					if (this.ws.readyState !== openState) {
						this.emitClosedError('Remote worker WebSocket send failed');
						break;
					}
				}
			}
			if (head >= this.pending.length) {
				this.pending.length = 0;
			} else if (head > 0) {
				this.pending.splice(0, head);
			}
		});
		this.ws.addEventListener('message', (ev: MessageEvent) => {
			if (this.closed) return;
			const wrapped: PoolWorkerMessageEvent = {
				siteKey: '',
				data: ev.data,
				message: ev.data,
				ports: [],
			};
			try {
				this.onmessage?.(wrapped);
			} catch {
				// isolate listener error
			}
			for (const listener of this.messageListeners) {
				try {
					listener(wrapped);
				} catch {
					// isolate listener error
				}
			}
		});
		this.ws.addEventListener('error', (ev: Event) => {
			if (this.closed) return;
			try {
				this.onerror?.(ev);
			} catch {
				// isolate listener error
			}
			for (const listener of this.errorListeners) {
				try {
					listener(ev);
				} catch {
					// isolate listener error
				}
			}
		});
		this.ws.addEventListener('close', (closeEv: Event) => {
			const c = closeEv as CloseEvent;
			const code = typeof c?.code === 'number' ? c.code : undefined;
			const reason = typeof c?.reason === 'string' && c.reason ? c.reason : '';
			const detail =
				code !== undefined
					? `Remote worker WebSocket closed (code ${code}${reason ? `: ${reason}` : ''})`
					: 'Remote worker WebSocket closed';
			this.emitClosedError(detail);
		});
	}

	private emitClosedError(message: string): void {
		if (this.closed) return;
		this.closed = true;
		this.pending.length = 0;
		const ev =
			typeof Event === 'function'
				? new Event('error')
				: ({ type: 'error' } as Event);
		try {
			(ev as Event & { message?: string }).message = message;
		} catch {
			// ignore readonly event property
		}
		try {
			this.onerror?.(ev);
		} catch {
			// isolate listener error
		}
		for (const listener of this.errorListeners) {
			try {
				listener(ev);
			} catch {
				// isolate listener error
			}
		}
	}

	postMessage(message: unknown, _transfer?: Transferable[]): void {
		if (this.closed) return;
		let payload: ArrayBuffer | ArrayBufferView | string | null = null;
		const candidate =
			message &&
			typeof message === 'object' &&
			'__stompTabId' in message &&
			'data' in message
				? (message as { data: unknown }).data
				: message;
		if (candidate instanceof ArrayBuffer) {
			payload = candidate;
		} else if (ArrayBuffer.isView(candidate)) {
			payload = new Uint8Array(
				candidate.buffer,
				candidate.byteOffset,
				candidate.byteLength,
			);
		} else if (candidate && typeof candidate === 'object') {
			// Skip OffscreenCanvas transfer messages over WebSocket.
			if ('offscreen' in candidate) return;
			if (containsBinaryData(candidate)) {
				// Plain objects carrying ArrayBuffer or ArrayBufferView payloads must
				// use the binary wire encoder; JSON.stringify turns binary fields into {}.
				try {
					payload = encodeWireFrame(
						resolveWireOpcode(candidate as Record<string, unknown>),
						candidate,
					);
				} catch {
					return;
				}
			} else {
				try {
					payload = JSON.stringify(candidate);
				} catch {
					return;
				}
			}
		} else if (typeof candidate === 'string') {
			payload = candidate;
		}
		if (payload === null) return;
		if (this.ws.readyState === 1 /* OPEN */) {
			try {
				this.ws.send(payload as ArrayBufferLike | ArrayBufferView | string);
			} catch {
				if (this.ws.readyState !== 1 /* OPEN */) {
					this.emitClosedError('Remote worker WebSocket send failed');
				}
			}
		} else if (this.ws.readyState === 0 /* CONNECTING */) {
			// Copy ArrayBuffer and ArrayBufferView payloads queued before open so
			// later mutation or detachment of the caller's scratch buffer cannot
			// corrupt queued frames.
			const queued = ArrayBuffer.isView(payload)
				? new Uint8Array(
						payload.buffer,
						payload.byteOffset,
						payload.byteLength,
					).slice()
				: payload instanceof ArrayBuffer
					? payload.slice(0)
					: payload;
			this.pending.push(queued);
		} else {
			this.emitClosedError('Remote worker WebSocket is not open');
		}
	}

	addEventListener(
		type: 'message',
		listener: (ev: PoolWorkerMessageEvent) => void,
	): void;
	addEventListener(type: 'error', listener: (ev: Event) => void): void;
	addEventListener(
		type: string,
		listener:
			| ((ev: PoolWorkerMessageEvent) => void)
			| ((ev: Event) => void)
			| EventListener,
	): void;
	addEventListener(
		type: string,
		listener:
			| ((ev: PoolWorkerMessageEvent) => void)
			| ((ev: Event) => void)
			| EventListener,
	): void {
		if (type === 'message') {
			this.messageListeners.add(
				listener as (ev: PoolWorkerMessageEvent) => void,
			);
		} else if (type === 'error') {
			this.errorListeners.add(listener as (ev: Event) => void);
		}
	}

	removeEventListener(
		type: 'message',
		listener: (ev: PoolWorkerMessageEvent) => void,
	): void;
	removeEventListener(type: 'error', listener: (ev: Event) => void): void;
	removeEventListener(
		type: string,
		listener:
			| ((ev: PoolWorkerMessageEvent) => void)
			| ((ev: Event) => void)
			| EventListener,
	): void;
	removeEventListener(
		type: string,
		listener:
			| ((ev: PoolWorkerMessageEvent) => void)
			| ((ev: Event) => void)
			| EventListener,
	): void {
		if (type === 'message') {
			this.messageListeners.delete(
				listener as (ev: PoolWorkerMessageEvent) => void,
			);
		} else if (type === 'error') {
			this.errorListeners.delete(listener as (ev: Event) => void);
		}
	}

	close(): void {
		this.terminate();
	}

	terminate(): void {
		if (this.closed) return;
		this.closed = true;
		this.pending.length = 0;
		this.messageListeners.clear();
		this.errorListeners.clear();
		this.onmessage = null;
		this.onerror = null;
		if (
			this.ws.readyState === 0 /* CONNECTING */ ||
			this.ws.readyState === 1 /* OPEN */
		) {
			try {
				this.ws.close(1000, 'terminate');
			} catch {
				// already closed
			}
		}
	}
}
