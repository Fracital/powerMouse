// A large body the reader falls behind on is let go at the origin and asked
// for again, by range, from where the transport stopped, once the reader
// has caught up.
//
// Natively a reader that stops or reads slowly (a media element that
// buffered what it wants, a page that reads a download slowly) holds the
// connection back: the browser stops reading the socket and TCP holds the
// origin back. Through the proxy nothing does: wisp has no flow control
// towards the client, so epoxy receives the body at the wire's speed
// whatever the reader takes, and keeps what it received in its stream's
// queue in the transport worker's wasm memory, which never shrinks. A
// 300 MB video the media element read 25 MB of was all in that memory
// within 20 s, and stayed there for the life of the tab: a few videos and
// Chrome runs out.
//
// So a body that can be resumed (a GET answered whole or in part, with a
// length, ranges, a strong validator and no content coding the transport
// decodes) is read through here. Its transport body is read as it arrives,
// so epoxy's queue stays short, into a queue of its own the collector gives
// back; when that queue holds BUFFER_MAX the reader has not taken while
// more than RESUME_MIN is still to come, the transport's body is cancelled
// (the origin's response ends), and once the reader has taken the queue
// down to RESUME_AT the rest is asked for with Range and If-Range. Only a
// 206 of exactly the rest, of the same version, carries on; anything else
// fails the body, as a connection that broke would. A reader that keeps up
// with the wire is never asked for again; one slower than the wire costs a
// request each BUFFER_MAX - RESUME_AT it takes.
import type {
	ProxyTransport,
	RawHeaders,
	TransferrableResponse,
} from '@mercuryworkshop/proxy-transports';
import { chromeProtocol } from './responseFacts';

const MiB = 1024 * 1024;
/** what may wait for the reader before the transport lets the body go */
export const BUFFER_MAX = 16 * MiB;
/** what is left waiting when the rest is asked for (covers the request's round trip) */
export const RESUME_AT = 4 * MiB;
/** what must still be to come for a full queue to let the body go (less is simply received) */
export const RESUME_MIN = 8 * MiB;

function isJsWs(c: number): boolean {
	return (
		c === 32 ||
		(c >= 9 && c <= 13) ||
		c === 160 ||
		c === 0xfeff ||
		(c >= 0x2000 && c <= 0x200a) ||
		c === 0x1680 ||
		c === 0x2028 ||
		c === 0x2029 ||
		c === 0x202f ||
		c === 0x205f ||
		c === 0x3000
	);
}
function isWeakEtag(etag: string): boolean {
	let i = 0;
	const len = etag.length;
	while (i < len) {
		const c = etag.charCodeAt(i);
		if (c === 87) return i + 1 < len && etag.charCodeAt(i + 1) === 47;
		if (isJsWs(c)) {
			i++;
			continue;
		}
		return false;
	}
	return false;
}
const CONTENT_RANGE_RE = /^\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/i;
const WS_CHAR_RE = /\s/;
const isWsAt = (s: string, i: number): boolean => {
	const c = s.charCodeAt(i);
	return c === 32 || (c >= 9 && c <= 13) || (c >= 127 && WS_CHAR_RE.test(s[i]));
};
const MAX_ACC = 900719925474099;

function parseContentRange(
	cr: string,
): { from: number; to: number; size: number } | null {
	const len = cr.length;
	let i = 0;
	while (i < len && isWsAt(cr, i)) i++;
	if (i + 6 > len) return null;
	if (
		(cr.charCodeAt(i) | 32) !== 98 ||
		(cr.charCodeAt(i + 1) | 32) !== 121 ||
		(cr.charCodeAt(i + 2) | 32) !== 116 ||
		(cr.charCodeAt(i + 3) | 32) !== 101 ||
		(cr.charCodeAt(i + 4) | 32) !== 115 ||
		!isWsAt(cr, i + 5)
	)
		return null;
	i += 6;
	while (i < len && isWsAt(cr, i)) i++;
	let from = 0;
	let has = false;
	while (i < len) {
		const c = cr.charCodeAt(i);
		if (c < 48 || c > 57) break;
		if (from > MAX_ACC) {
			const range = CONTENT_RANGE_RE.exec(cr);
			if (!range) return null;
			const rf = Number(range[1]);
			const rt = Number(range[2]);
			const rs = Number(range[3]);
			return rf <= rt && rt < rs ? { from: rf, to: rt, size: rs } : null;
		}
		from = from * 10 + (c - 48);
		has = true;
		i++;
	}
	if (!has || i >= len || cr.charCodeAt(i) !== 45) return null;
	i++;
	let to = 0;
	has = false;
	while (i < len) {
		const c = cr.charCodeAt(i);
		if (c < 48 || c > 57) break;
		if (to > MAX_ACC) {
			const range = CONTENT_RANGE_RE.exec(cr);
			if (!range) return null;
			const rf = Number(range[1]);
			const rt = Number(range[2]);
			const rs = Number(range[3]);
			return rf <= rt && rt < rs ? { from: rf, to: rt, size: rs } : null;
		}
		to = to * 10 + (c - 48);
		has = true;
		i++;
	}
	if (!has || i >= len || cr.charCodeAt(i) !== 47) return null;
	i++;
	let size = 0;
	has = false;
	while (i < len) {
		const c = cr.charCodeAt(i);
		if (c < 48 || c > 57) break;
		if (size > MAX_ACC) {
			const range = CONTENT_RANGE_RE.exec(cr);
			if (!range) return null;
			const rf = Number(range[1]);
			const rt = Number(range[2]);
			const rs = Number(range[3]);
			return rf <= rt && rt < rs ? { from: rf, to: rt, size: rs } : null;
		}
		size = size * 10 + (c - 48);
		has = true;
		i++;
	}
	if (!has) return null;
	while (i < len && isWsAt(cr, i)) i++;
	if (i !== len) return null;
	return from <= to && to < size ? { from, to, size } : null;
}
const BYTES_WORD_RE = /\bbytes\b/i;
const DIGITS_RE = /^\s*\d+\s*$/;

const hasBytesWord = (value: string): boolean => {
	if (value === 'bytes') return true;
	return value.length >= 5 && BYTES_WORD_RE.test(value);
};

const isTrimmedDigits = (s: string): boolean => {
	const len = s.length;
	let i = 0;
	while (i < len) {
		const c = s.charCodeAt(i);
		if (c === 32 || c === 9) i++;
		else if (c < 48 || c > 57) return DIGITS_RE.test(s);
		else break;
	}
	const start = i;
	while (i < len) {
		const c = s.charCodeAt(i);
		if (c >= 48 && c <= 57) i++;
		else break;
	}
	if (i === start) return false;
	while (i < len) {
		const c = s.charCodeAt(i);
		if (c === 32 || c === 9) i++;
		else
			return c > 126 || c === 10 || c === 11 || c === 12 || c === 13
				? DIGITS_RE.test(s)
				: false;
	}
	return true;
};
const ZERO_HWM: QueuingStrategy<Uint8Array> = { highWaterMark: 0 };
const ignore = () => {};

/** the run of bytes a response holds of its resource, null when it cannot be resumed */
function resumable(
	method: string,
	response: TransferrableResponse,
): { from: number; to: number; size: number; validator: string } | null {
	const status = response.status;
	if (method !== 'GET' || (status !== 200 && status !== 206)) return null;
	const headers = response.headers;
	const is206 = status === 206;
	let seenEncoding = false;
	let etag: string | null = null;
	let lastModified: string | null = null;
	let contentRange: string | null = null;
	let acceptRanges: string | null = null;
	let contentLength: string | null = null;
	for (let i = 0; i < headers.length; i++) {
		const entry = headers[i];
		const key = entry[0];
		const len = key.length;
		if (len === 4) {
			if (
				etag === null &&
				(key === 'etag' ||
					key === 'ETag' ||
					((key.charCodeAt(0) | 32) === 101 &&
						(key.charCodeAt(1) | 32) === 116 &&
						(key.charCodeAt(2) | 32) === 97 &&
						(key.charCodeAt(3) | 32) === 103))
			) {
				etag = entry[1];
			}
		} else if (len === 13) {
			const c = key.charCodeAt(0);
			if (c === 108 || c === 76) {
				if (
					lastModified === null &&
					(key === 'last-modified' ||
						key === 'Last-Modified' ||
						key.toLowerCase() === 'last-modified')
				)
					lastModified = entry[1];
			} else if (is206) {
				if (
					contentRange === null &&
					(c === 99 || c === 67) &&
					(key.charCodeAt(1) | 32) === 111 &&
					(key === 'content-range' ||
						key === 'Content-Range' ||
						key.toLowerCase() === 'content-range')
				)
					contentRange = entry[1];
			} else if (
				acceptRanges === null &&
				(c === 97 || c === 65) &&
				(key === 'accept-ranges' ||
					key === 'Accept-Ranges' ||
					key.toLowerCase() === 'accept-ranges')
			) {
				acceptRanges = entry[1];
			}
		} else if (len === 14) {
			if (!is206 && contentLength === null) {
				const c = key.charCodeAt(0);
				if (
					(c === 99 || c === 67) &&
					(key === 'content-length' ||
						key === 'Content-Length' ||
						key.toLowerCase() === 'content-length')
				)
					contentLength = entry[1];
			}
		} else if (len === 16) {
			if (!seenEncoding) {
				const c = key.charCodeAt(0);
				if (
					(c === 99 || c === 67) &&
					(key === 'content-encoding' ||
						key === 'Content-Encoding' ||
						key.toLowerCase() === 'content-encoding')
				) {
					seenEncoding = true;
					const value = entry[1];
					if (value !== 'identity') {
						let start = 0;
						let end = value.length;
						while (start < end && value.charCodeAt(start) <= 32) start++;
						while (end > start && value.charCodeAt(end - 1) <= 32) end--;
						const vLen = end - start;
						if (
							(start > 0 && value.charCodeAt(start - 1) > 127) ||
							(start < end && value.charCodeAt(start) > 127) ||
							(end > start && value.charCodeAt(end - 1) > 127)
						) {
							if (value.trim().toLowerCase() !== 'identity') return null;
						} else if (
							vLen !== 8 ||
							(value.charCodeAt(start) | 32) !== 105 ||
							(value.charCodeAt(start + 1) | 32) !== 100 ||
							(value.charCodeAt(start + 2) | 32) !== 101 ||
							(value.charCodeAt(start + 3) | 32) !== 110 ||
							(value.charCodeAt(start + 4) | 32) !== 116 ||
							(value.charCodeAt(start + 5) | 32) !== 105 ||
							(value.charCodeAt(start + 6) | 32) !== 116 ||
							(value.charCodeAt(start + 7) | 32) !== 121
						) {
							return null;
						}
					}
				}
			}
		}
	}
	const validator = etag !== null && !isWeakEtag(etag) ? etag : lastModified;
	if (validator === null) return null;
	if (is206) {
		if (contentRange === null) return null;
		const range = parseContentRange(contentRange);
		return range
			? { from: range.from, to: range.to, size: range.size, validator }
			: null;
	}
	if (acceptRanges === null || !hasBytesWord(acceptRanges)) return null;
	if (contentLength === null || !isTrimmedDigits(contentLength)) return null;
	const size = Number(contentLength);
	return size > 0 ? { from: 0, to: size - 1, size, validator } : null;
}

/**
 * `response`'s body, read so that a reader that falls behind lets it go and
 * resumes it by range as it catches up (see above); the body as it is when
 * it cannot be resumed or is too short to matter
 */
export function resumableBody(
	transport: ProxyTransport,
	remote: URL,
	method: string,
	headers: RawHeaders,
	response: TransferrableResponse,
): ReadableStream<Uint8Array> {
	const body = response.body as ReadableStream<Uint8Array>;
	// HTTP/2 and HTTP/3 have per-stream flow-control windows of their own;
	// skip the extra JS stream and range-restart wrapper on those transports.
	const protocol = chromeProtocol(
		(response as { httpVersion?: unknown }).httpVersion,
	);
	if (protocol === 'h2' || protocol === 'h3') return body;
	const run = resumable(method, response);
	if (!run || run.to - run.from + 1 <= RESUME_MIN) return body;
	let reader: ReadableStreamDefaultReader<Uint8Array> | null = body.getReader();
	/** the next byte of the resource the transport is to send */
	let received = run.from;
	/** what the transport sent that the reader has not taken */
	const queue: Uint8Array[] = [];
	let queueHead = 0;
	let queued = 0;
	let ended = false;
	let cancelled = false;
	let failure: { error: unknown } | null = null;
	let pumping: Promise<void> | null = null;
	let wake: (() => void) | null = null;
	const woken = () => {
		const resolve = wake;
		wake = null;
		resolve?.();
	};
	const resume = async (): Promise<ReadableStreamDefaultReader<Uint8Array>> => {
		const sent: RawHeaders = [];
		for (let i = 0; i < headers.length; i++) {
			const entry = headers[i];
			const name = entry[0];
			const len = name.length;
			if (len === 5) {
				if (
					name === 'range' ||
					name === 'Range' ||
					((name.charCodeAt(0) | 32) === 114 &&
						(name.charCodeAt(1) | 32) === 97 &&
						(name.charCodeAt(2) | 32) === 110 &&
						(name.charCodeAt(3) | 32) === 103 &&
						(name.charCodeAt(4) | 32) === 101)
				)
					continue;
			} else if (len === 8) {
				if (
					name === 'if-range' ||
					name === 'If-Range' ||
					((name.charCodeAt(0) | 32) === 105 &&
						(name.charCodeAt(1) | 32) === 102 &&
						name.charCodeAt(2) === 45 &&
						(name.charCodeAt(3) | 32) === 114 &&
						(name.charCodeAt(4) | 32) === 97 &&
						(name.charCodeAt(5) | 32) === 110 &&
						(name.charCodeAt(6) | 32) === 103 &&
						(name.charCodeAt(7) | 32) === 101)
				)
					continue;
			}
			sent.push(entry);
		}
		sent.push(['Range', `bytes=${received}-${run.to}`]);
		sent.push(['If-Range', run.validator]);
		const answer = await transport.request(
			remote,
			method,
			null,
			sent,
			undefined,
		);
		const again =
			answer.status === 206 && answer.body instanceof ReadableStream
				? resumable(method, answer)
				: null;
		if (
			!again ||
			again.from !== received ||
			again.to !== run.to ||
			again.size !== run.size ||
			again.validator !== run.validator
		) {
			if (answer.body instanceof ReadableStream)
				await answer.body.cancel().catch(ignore);
			throw new TypeError('the resource changed while it was read');
		}
		return (answer.body as ReadableStream<Uint8Array>).getReader();
	};
	/** reads the transport's body into the queue until it ends or the queue is full */
	const pump = async () => {
		try {
			const next = reader ?? (await resume());
			if (cancelled) {
				await next.cancel().catch(ignore);
				return;
			}
			reader = next;
			for (;;) {
				const { done, value } = await next.read();
				if (cancelled) return;
				if (done) {
					ended = true;
					reader = null;
					return;
				}
				queue.push(value);
				queued += value.byteLength;
				received += value.byteLength;
				woken();
				if (queued >= BUFFER_MAX && run.to - received + 1 > RESUME_MIN) {
					reader = null;
					await next.cancel('the reader fell behind').catch(ignore);
					return;
				}
			}
		} catch (error) {
			reader = null;
			failure = { error };
		} finally {
			pumping = null;
			woken();
		}
	};
	pumping = pump();
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				while (queueHead === queue.length && !ended && !failure && !cancelled) {
					pumping ??= pump();
					await new Promise<void>((resolve) => (wake = resolve));
				}
				if (cancelled) return;
				if (queueHead < queue.length) {
					const chunk = queue[queueHead];
					queue[queueHead++] = undefined!;
					if (queueHead === queue.length) {
						queue.length = 0;
						queueHead = 0;
					}
					queued -= chunk.byteLength;
					controller.enqueue(chunk);
					if (
						!cancelled &&
						!pumping &&
						!ended &&
						!failure &&
						queued <= RESUME_AT
					)
						pumping = pump();
				} else if (failure) controller.error(failure.error);
				else controller.close();
			},
			cancel(reason) {
				cancelled = true;
				queue.length = 0;
				queueHead = 0;
				queued = 0;
				woken();
				const current = reader;
				reader = null;
				return current?.cancel(reason);
			},
		},
		ZERO_HWM,
	);
}
