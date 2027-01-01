/**
 * Client-side adoption of server-handshaken WebSockets (`ENTRY_WS_HANDOFF = 12`)
 * over holyWisp TCP streams (`<32-hex-token>.ws-handoff.stomp.internal:443`).
 *
 * Wire framing over the Wisp TCP stream (bidirectional):
 *   `[opcode: u8][len: u32 LE][payload: len bytes]`
 *   where opcode:
 *     1 = text (UTF-8)
 *     2 = binary
 *     8 = close (`[code: u16 BE][reason UTF-8]`, or empty)
 *     9 = ping
 *    10 = pong
 */

import { decodeBase64 } from '../base64';
import type { WsHandoffFrame, WsHandoffPayload } from '../edgeBundleWire';
import type { StreamMessage } from '../transport/messages';

export const WS_HANDOFF_SENTINEL_SUFFIX = '.ws-handoff.stomp.internal';
export const WS_HANDOFF_PORT = 443;

export const WS_HANDOFF_OP_TEXT = 1;
export const WS_HANDOFF_OP_BINARY = 2;
export const WS_HANDOFF_OP_CLOSE = 8;
export const WS_HANDOFF_OP_PING = 9;
export const WS_HANDOFF_OP_PONG = 10;

const MAX_WIRE_FRAME_BYTES = 4 * 1024 * 1024;
const EMPTY_BYTES = new Uint8Array(0);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type OpenTcpStreamFn = (
	host: string,
	port: number,
) => Promise<MessagePort>;

export interface DecodedHandoffWireFrame {
	opcode: number;
	payload: Uint8Array;
}

export function encodeHandoffWireFrame(
	opcode: number,
	payload: Uint8Array,
): ArrayBuffer {
	const len = payload.byteLength >>> 0;
	const buf = new ArrayBuffer(5 + len);
	const out = new Uint8Array(buf);
	out[0] = opcode & 0xff;
	out[1] = len & 0xff;
	out[2] = (len >>> 8) & 0xff;
	out[3] = (len >>> 16) & 0xff;
	out[4] = (len >>> 24) & 0xff;
	out.set(payload, 5);
	return buf;
}

export function encodeClosePayload(code?: number, reason?: string): Uint8Array {
	if (code === undefined) return new Uint8Array(0);
	const reasonBytes = reason ? textEncoder.encode(reason) : new Uint8Array(0);
	const out = new Uint8Array(2 + reasonBytes.byteLength);
	const c = code & 0xffff;
	out[0] = (c >>> 8) & 0xff;
	out[1] = c & 0xff;
	out.set(reasonBytes, 2);
	return out;
}

export function decodeClosePayload(payload: Uint8Array): {
	code: number;
	reason: string;
} {
	if (payload.byteLength < 2) {
		return { code: 1005, reason: '' };
	}
	const code = (payload[0] << 8) | payload[1];
	const reason =
		payload.byteLength > 2 ? textDecoder.decode(payload.subarray(2)) : '';
	return { code, reason };
}

export class HandoffWireStreamDecoder {
	private pending: Uint8Array = EMPTY_BYTES;
	private pendingLen = 0;

	push(chunk: Uint8Array, zeroCopy = false): DecodedHandoffWireFrame[] {
		if (chunk.byteLength === 0) return [];
		if (this.pendingLen === 0 && chunk.byteLength >= 5) {
			const opcode = chunk[0];
			const len =
				(chunk[1] | (chunk[2] << 8) | (chunk[3] << 16) | (chunk[4] << 24)) >>>
				0;
			if (len > MAX_WIRE_FRAME_BYTES) {
				throw new RangeError(`WS handoff frame exceeds max size (${len})`);
			}
			if (5 + len === chunk.byteLength) {
				const payload =
					len === 0
						? EMPTY_BYTES
						: zeroCopy
							? chunk.subarray(5)
							: chunk.slice(5);
				return [{ opcode, payload }];
			}
		}
		let buf: Uint8Array;
		let bufLen: number;
		let fromPending: boolean;
		if (this.pendingLen === 0) {
			buf = chunk;
			bufLen = chunk.byteLength;
			fromPending = false;
		} else {
			const needed = this.pendingLen + chunk.byteLength;
			if (needed > this.pending.byteLength) {
				let nextCap = Math.max(this.pending.byteLength * 2, 256);
				while (nextCap < needed) nextCap *= 2;
				const grown = new Uint8Array(nextCap);
				grown.set(this.pending.subarray(0, this.pendingLen), 0);
				this.pending = grown;
			}
			this.pending.set(chunk, this.pendingLen);
			this.pendingLen = needed;
			buf = this.pending;
			bufLen = needed;
			fromPending = true;
		}

		const frames: DecodedHandoffWireFrame[] = [];
		let offset = 0;
		let returnedPendingView = false;

		while (offset + 5 <= bufLen) {
			const opcode = buf[offset];
			const len =
				(buf[offset + 1] |
					(buf[offset + 2] << 8) |
					(buf[offset + 3] << 16) |
					(buf[offset + 4] << 24)) >>>
				0;
			if (len > MAX_WIRE_FRAME_BYTES) {
				throw new RangeError(`WS handoff frame exceeds max size (${len})`);
			}
			if (offset + 5 + len > bufLen) {
				break;
			}
			const payload =
				len === 0
					? EMPTY_BYTES
					: zeroCopy
						? buf.subarray(offset + 5, offset + 5 + len)
						: buf.slice(offset + 5, offset + 5 + len);
			if (fromPending && zeroCopy && len > 0) returnedPendingView = true;
			frames.push({ opcode, payload });
			offset += 5 + len;
		}

		const rem = bufLen - offset;
		if (fromPending) {
			if (returnedPendingView) {
				this.pending =
					rem > 0 ? this.pending.slice(offset, bufLen) : EMPTY_BYTES;
				this.pendingLen = rem;
			} else if (rem > 0) {
				if (offset > 0) this.pending.copyWithin(0, offset, bufLen);
				this.pendingLen = rem;
			} else {
				this.pendingLen = 0;
				if (this.pending.byteLength > 65536) this.pending = EMPTY_BYTES;
			}
		} else if (rem > 0) {
			if (rem > this.pending.byteLength) {
				let nextCap = Math.max(this.pending.byteLength * 2, 256);
				while (nextCap < rem) nextCap *= 2;
				this.pending = new Uint8Array(nextCap);
			}
			this.pending.set(chunk.subarray(offset, bufLen), 0);
			this.pendingLen = rem;
		} else {
			this.pendingLen = 0;
			if (this.pending.byteLength > 65536) this.pending = EMPTY_BYTES;
		}
		return frames;
	}
}

const B64_VALID_RE = /^[A-Za-z0-9+/]*={0,2}$/;
let lenientB64Table: Int8Array | null = null;

function decodeBase64ToArrayBuffer(b64: string): ArrayBuffer {
	if (b64.length % 4 === 0 && B64_VALID_RE.test(b64)) {
		const out = decodeBase64(b64);
		return out.byteOffset === 0 && out.byteLength === out.buffer.byteLength
			? out.buffer
			: out.slice().buffer;
	}
	if (typeof atob === 'function') {
		try {
			const bin = atob(b64);
			const out = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) {
				out[i] = bin.charCodeAt(i);
			}
			return out.buffer;
		} catch {
			// Fall back to lenient decoder on non-standard base64 input.
		}
	}
	let table = lenientB64Table;
	if (!table) {
		table = new Int8Array(128).fill(-1);
		const alphabet =
			'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
		for (let k = 0; k < 64; k++) table[alphabet.charCodeAt(k)] = k;
		lenientB64Table = table;
	}
	const outLen = Math.floor((b64.length * 3) / 4);
	const out = new Uint8Array(outLen);
	let o = 0;
	let q0 = -1;
	let q1 = -1;
	let q2 = -1;
	let qCount = 0;
	for (let i = 0; i < b64.length; i++) {
		const code = b64.charCodeAt(i);
		if (code >= 128) continue;
		const val = table[code];
		if (val < 0) continue;
		if (qCount === 0) {
			q0 = val;
			qCount = 1;
		} else if (qCount === 1) {
			q1 = val;
			qCount = 2;
		} else if (qCount === 2) {
			q2 = val;
			qCount = 3;
		} else {
			out[o++] = (q0 << 2) | (q1 >> 4);
			out[o++] = ((q1 & 0x0f) << 4) | (q2 >> 2);
			out[o++] = ((q2 & 0x03) << 6) | val;
			qCount = 0;
		}
	}
	if (qCount >= 2) {
		out[o++] = (q0 << 2) | (q1 >> 4);
		if (qCount === 3 && o < outLen) out[o++] = ((q1 & 0x0f) << 4) | (q2 >> 2);
	}
	return o === out.length ? out.buffer : out.slice(0, o).buffer;
}

function replayBufferedFrame(
	frame: WsHandoffFrame,
	onmessage: (data: string | ArrayBuffer) => void,
	onclose: (code: number, reason: string) => void,
): boolean {
	if (frame.opcode === WS_HANDOFF_OP_TEXT) {
		onmessage(frame.data ?? '');
		return false;
	}
	if (frame.opcode === WS_HANDOFF_OP_BINARY) {
		onmessage(decodeBase64ToArrayBuffer(frame.data ?? ''));
		return false;
	}
	if (frame.opcode === WS_HANDOFF_OP_CLOSE) {
		onclose(frame.code ?? 1005, frame.reason ?? '');
		return true;
	}
	return false;
}

export interface AdoptWsHandoffResult {
	send: (
		data: string | ArrayBuffer | ArrayBufferView | Uint8Array | Blob,
	) => void;
	close: (code?: number, reason?: string) => void;
}

/**
 * Adopt a pre-handshaken live WebSocket via holyWisp TCP stream.
 * If adoption fails (expired/rejected token or unsupported transport),
 * seamlessly invokes `fallback()` and forwards any queued sends/closes.
 */
export function adoptWsHandoff(
	handoff: WsHandoffPayload,
	openTcpStream: OpenTcpStreamFn,
	onopen: (protocol: string, extensions: string) => void,
	onmessage: (data: string | ArrayBuffer | Blob | Uint8Array) => void,
	onclose: (code: number, reason: string) => void,
	fallback: () => AdoptWsHandoffResult | null,
): AdoptWsHandoffResult {
	let port: MessagePort | null = null;
	let fallbackEntry: AdoptWsHandoffResult | null = null;
	let closed = false;
	let closeFired = false;
	let openFired = false;
	let receivedData = false;
	let openTimer: ReturnType<typeof setTimeout> | null = null;
	let closeCode: number | undefined;
	let closeReason: string | undefined;
	const pendingSends: Array<
		string | ArrayBuffer | ArrayBufferView | Uint8Array | Blob
	> = [];

	const clearOpenTimer = (): void => {
		if (openTimer !== null) {
			clearTimeout(openTimer);
			openTimer = null;
		}
	};

	const fireCloseOnce = (code: number, reason: string): void => {
		clearOpenTimer();
		if (closeFired) return;
		closeFired = true;
		closed = true;
		onclose(code, reason);
	};

	const activateFallback = (): void => {
		clearOpenTimer();
		if (closed) {
			fireCloseOnce(closeCode ?? 1000, closeReason ?? '');
			return;
		}
		if (fallbackEntry) return;
		const fb = fallback();
		if (!fb) {
			fireCloseOnce(1006, 'WebSocket fallback unavailable');
			return;
		}
		fallbackEntry = fb;
		let head = 0;
		while (!closed && head < pendingSends.length) {
			fb.send(pendingSends[head++]);
		}
		if (head >= pendingSends.length) {
			pendingSends.length = 0;
		} else if (head > 0) {
			pendingSends.splice(0, head);
		}
	};

	const commitOpen = (): void => {
		if (closed || openFired || !port) return;
		clearOpenTimer();
		openFired = true;
		const activePort = port;
		onopen(handoff.protocol || '', '');
		for (const bf of handoff.bufferedFrames) {
			if (closed) break;
			const wasClose = replayBufferedFrame(bf, onmessage, (c, r) => {
				try {
					activePort.close();
				} catch {
					// Ignore.
				}
				port = null;
				fireCloseOnce(c, r);
			});
			if (wasClose) return;
		}
		let head = 0;
		while (!closed && port && head < pendingSends.length) {
			const next = pendingSends[head++];
			try {
				sendFrameToPort(port, next);
			} catch {
				break;
			}
		}
		if (head >= pendingSends.length) {
			pendingSends.length = 0;
		} else if (head > 0) {
			pendingSends.splice(0, head);
		}
	};

	const sendFrameToPort = (
		targetPort: MessagePort,
		data: string | ArrayBuffer | ArrayBufferView | Uint8Array | Blob,
	): void => {
		if (typeof data === 'string') {
			const encoded = encodeHandoffWireFrame(
				WS_HANDOFF_OP_TEXT,
				textEncoder.encode(data),
			);
			targetPort.postMessage(
				{ type: 'data', data: encoded } satisfies StreamMessage,
				[encoded],
			);
			return;
		}
		if (data instanceof ArrayBuffer) {
			const encoded = encodeHandoffWireFrame(
				WS_HANDOFF_OP_BINARY,
				new Uint8Array(data),
			);
			targetPort.postMessage(
				{ type: 'data', data: encoded } satisfies StreamMessage,
				[encoded],
			);
			return;
		}
		if (ArrayBuffer.isView(data)) {
			const view = new Uint8Array(
				data.buffer,
				data.byteOffset,
				data.byteLength,
			);
			const encoded = encodeHandoffWireFrame(WS_HANDOFF_OP_BINARY, view);
			targetPort.postMessage(
				{ type: 'data', data: encoded } satisfies StreamMessage,
				[encoded],
			);
			return;
		}
		if (typeof Blob !== 'undefined' && data instanceof Blob) {
			void data.arrayBuffer().then(
				(ab) => {
					if (closed || !port || targetPort !== port) return;
					const encoded = encodeHandoffWireFrame(
						WS_HANDOFF_OP_BINARY,
						new Uint8Array(ab),
					);
					try {
						targetPort.postMessage(
							{ type: 'data', data: encoded } satisfies StreamMessage,
							[encoded],
						);
					} catch {
						// Ignore send on closed port.
					}
				},
				() => {
					// Ignore unreadable/revoked Blob rejection.
				},
			);
		}
	};

	const send = (
		data: string | ArrayBuffer | ArrayBufferView | Uint8Array | Blob,
	): void => {
		if (closed) return;
		if (fallbackEntry) {
			fallbackEntry.send(data);
			return;
		}
		if (port && openFired) {
			try {
				sendFrameToPort(port, data);
			} catch {
				// Ignore send on closed port.
			}
			return;
		}
		pendingSends.push(data);
	};

	const close = (code?: number, reason?: string): void => {
		if (closed) return;
		closed = true;
		clearOpenTimer();
		closeCode = code;
		closeReason = reason;
		pendingSends.length = 0;
		if (fallbackEntry) {
			try {
				fallbackEntry.close(code, reason);
			} catch {
				// Ignore close errors.
			}
			return;
		}
		if (port) {
			try {
				const frame = encodeHandoffWireFrame(
					WS_HANDOFF_OP_CLOSE,
					encodeClosePayload(code ?? 1000, reason ?? ''),
				);
				port.postMessage(
					{ type: 'data', data: frame } satisfies StreamMessage,
					[frame],
				);
				port.postMessage({ type: 'close' } satisfies StreamMessage);
				port.close();
			} catch {
				// Ignore close errors.
			}
			port = null;
			fireCloseOnce(code ?? 1000, reason ?? '');
		}
	};

	const host = `${handoff.token}${WS_HANDOFF_SENTINEL_SUFFIX}`;
	void openTcpStream(host, WS_HANDOFF_PORT).then(
		(openedPort) => {
			if (closed) {
				try {
					openedPort.postMessage({ type: 'close' } satisfies StreamMessage);
					openedPort.close();
				} catch {
					// Ignore close errors.
				}
				fireCloseOnce(closeCode ?? 1000, closeReason ?? '');
				return;
			}

			port = openedPort;
			const decoder = new HandoffWireStreamDecoder();

			openedPort.onmessage = (ev: MessageEvent<StreamMessage>) => {
				if (closed) return;
				const msg = ev.data;
				if (!msg || typeof msg !== 'object') return;
				if (msg.type === 'close') {
					try {
						openedPort.close();
					} catch {
						// Ignore.
					}
					port = null;
					// If the Wisp server rejected the handoff stream asynchronously
					// (e.g. HW_CLOSE_UNREACHABLE 0x42) before open was committed and
					// before any data arrived, transparently fall back to a normal WS.
					if (!openFired && !receivedData) {
						activateFallback();
						return;
					}
					fireCloseOnce(1006, msg.reason ?? '');
					return;
				}
				if (msg.type === 'data') {
					receivedData = true;
					if (!openFired) {
						commitOpen();
						if (closed) return;
					}
					let frames: DecodedHandoffWireFrame[];
					try {
						frames = decoder.push(new Uint8Array(msg.data), true);
					} catch {
						try {
							openedPort.postMessage({ type: 'close' } satisfies StreamMessage);
							openedPort.close();
						} catch {
							// Ignore.
						}
						port = null;
						fireCloseOnce(1002, 'Protocol error');
						return;
					}
					for (const frame of frames) {
						if (closed) break;
						if (frame.opcode === WS_HANDOFF_OP_TEXT) {
							onmessage(textDecoder.decode(frame.payload));
						} else if (frame.opcode === WS_HANDOFF_OP_BINARY) {
							const copy = new Uint8Array(frame.payload.byteLength);
							copy.set(frame.payload);
							onmessage(copy.buffer);
						} else if (frame.opcode === WS_HANDOFF_OP_PING) {
							const pong = encodeHandoffWireFrame(
								WS_HANDOFF_OP_PONG,
								frame.payload,
							);
							try {
								openedPort.postMessage(
									{ type: 'data', data: pong } satisfies StreamMessage,
									[pong],
								);
							} catch {
								// Ignore.
							}
						} else if (frame.opcode === WS_HANDOFF_OP_CLOSE) {
							const { code, reason } = decodeClosePayload(frame.payload);
							try {
								openedPort.close();
							} catch {
								// Ignore.
							}
							port = null;
							fireCloseOnce(code, reason);
							break;
						}
					}
				}
			};
			if (typeof openedPort.start === 'function') {
				openedPort.start();
			}

			// Wait briefly for an immediate async Wisp rejection (`close` on 0x42)
			// before committing `open` + replaying buffered frames, so an outdated
			// edge or expired token seamlessly falls back instead of closing with 1006.
			if (!closed && !openFired && port === openedPort) {
				openTimer = setTimeout(() => {
					openTimer = null;
					commitOpen();
				}, 40);
			}
		},
		() => {
			// Seamless fallback to normal proxied WebSocket on rejection/expiry/unsupported transport.
			activateFallback();
		},
	);

	return { send, close };
}
