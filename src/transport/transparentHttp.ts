// Lightweight client-side transparent HTTP/S transport for holyWisp's Wisp v2
// extension 0xE5 (stream type 0x04, binary TLV framing inside DATA packets).
//
// Only requests whose hostname matches the explicitly configured
// `transparentDomains` list use 0x04 streams; all other HTTP/S traffic,
// WebSockets, WebTransport, and raw TCP/UDP stay on the underlying end-to-end
// encrypted transport (`base`). When the relay does not advertise 0xE5 or
// closes a 0x04 CONNECT with 0x48 (not allowlisted), the request falls back
// cleanly to `base`.
import type {
	ProxyTransport,
	RawHeaders,
	TransferrableResponse,
} from '@mercuryworkshop/proxy-transports';
import { fastCanonicalHost } from '../urlShape';
import { NETWORK_PARTITION } from './networkPartition';
import { REQUEST_QUEUE } from './requestQueue';
import { logTransport, transportLog, wispNote } from './transportLog';

// Wisp v2 packet types
const WISP_CONNECT = 0x01;
const WISP_DATA = 0x02;
const WISP_CONTINUE = 0x03;
const WISP_CLOSE = 0x04;
const WISP_INFO = 0x05;

// Wisp stream types and close reasons
const STREAM_HTTP = 0x04;
const CLOSE_VOLUNTARY = 0x02;
const CLOSE_BLOCKED = 0x48;

// Wisp v2 extension 0xE5 (transparent HTTP/S)
const EXT_TRANSPARENT_HTTP = 0xe5;
const EXT_VERSION = 1;
const EXT_FLAGS = 0x03;

// Transparent HTTP/S TLV frame types
const TLV_REQ_HEAD = 0x01;
const TLV_REQ_BODY = 0x02;
const TLV_REQ_END = 0x03;
const TLV_RESP_HEAD = 0x11;
const TLV_RESP_BODY = 0x12;
const TLV_RESP_END = 0x13;
const TLV_ERROR = 0x14;

// REQ_HEAD / RESP_HEAD flags
const REQ_FLAG_HTTPS = 0x01;
const REQ_FLAG_END_STREAM = 0x02;
const RESP_FLAG_END_STREAM = 0x01;

const MAX_HEADERS = 128;
const BODY_CHUNK_SIZE = 32768;
const HANDSHAKE_TIMEOUT_MS = 10000;
const UNSUPPORTED_RETRY_MS = 60000;
const REFUSED_HOST_TTL_MS = 60000;

const isHopByHop = (lower: string): boolean =>
	lower === 'connection' ||
	lower === 'keep-alive' ||
	lower === 'proxy-connection' ||
	lower === 'transfer-encoding' ||
	lower === 'upgrade' ||
	lower === 'te';

const textEncoder = new TextEncoder();

function encodeAsciiOrUtf8(s: string): Uint8Array {
	const len = s.length;
	if (len > 128) return textEncoder.encode(s);
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c > 127) return textEncoder.encode(s);
		out[i] = c;
	}
	return out;
}
const textDecoder = new TextDecoder();

export interface TransparentHttpOptions {
	/** Wisp server URL (`ws://` or `wss://`) */
	wisp: string;
	/**
	 * Exact hostnames (`ads.example.com`) or wildcard suffixes (`*.rev.iq`,
	 * `.rev.iq`) routed over transparent HTTP/S streams (0x04). Empty means off.
	 */
	domains: string[];
	/** ms to wait for the Wisp v2 INFO handshake before falling back (10000) */
	handshakeTimeoutMs?: number;
}

/** Normalize a hostname or pattern: trim, strip brackets/trailing dots, lowercase. */
function normalizeHost(raw: string): string {
	let s = raw.trim().toLowerCase();
	while (s.endsWith('.')) s = s.slice(0, -1);
	if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
	return s;
}

/**
 * Compile domain patterns matching holyWisp's `hw_hostlist_match`:
 * `*.example.com` and `.example.com` match subdomains on a label boundary
 * (`a.example.com`, not `example.com`); bare names match literally.
 */
export function compileDomainMatcher(
	patterns: readonly string[],
): (hostname: string) => boolean {
	const exact = new Set<string>();
	const suffixes = new Set<string>();
	for (const raw of patterns) {
		const trimmed = raw.trim().toLowerCase();
		if (!trimmed) continue;
		if (trimmed.startsWith('*.')) {
			const rest = normalizeHost(trimmed.slice(2));
			if (rest) suffixes.add(rest);
			continue;
		}
		const norm = normalizeHost(trimmed);
		if (!norm) continue;
		if (norm === '*')
			return (hostname: string) => normalizeHost(hostname) !== '';
		if (norm.startsWith('.')) {
			const rest = norm.slice(1);
			if (rest) suffixes.add(rest);
		} else {
			exact.add(norm);
		}
	}
	if (exact.size === 0 && suffixes.size === 0) return () => false;
	return (hostname: string): boolean => {
		const norm = normalizeHost(hostname);
		if (!norm) return false;
		if (exact.has(norm)) return true;
		if (suffixes.size === 0) return false;
		let dot = norm.indexOf('.');
		while (dot !== -1) {
			if (suffixes.has(norm.slice(dot + 1))) return true;
			dot = norm.indexOf('.', dot + 1);
		}
		return false;
	};
}

function isTwoLabelPublicSuffix(s: string): boolean {
	const len = s.length;
	if (len !== 5 && len !== 6) return false;
	switch (s) {
		case 'co.uk':
		case 'org.uk':
		case 'gov.uk':
		case 'ac.uk':
		case 'com.au':
		case 'net.au':
		case 'org.au':
		case 'co.jp':
		case 'ne.jp':
		case 'or.jp':
		case 'com.br':
		case 'com.mx':
		case 'co.nz':
		case 'co.za':
		case 'com.cn':
		case 'co.in':
		case 'com.tw':
		case 'co.kr':
			return true;
		default:
			return false;
	}
}

function extractHostname(rawUrl: string): string {
	if (!rawUrl || rawUrl.indexOf(':') === -1) return '';
	const fast = fastCanonicalHost(rawUrl);
	if (fast !== null) return fast;
	try {
		return normalizeHost(new URL(rawUrl).hostname);
	} catch {
		return '';
	}
}

function registrableDomain(hostname: string): string {
	if (!hostname) return '';
	const d1 = hostname.lastIndexOf('.');
	if (d1 <= 0) return hostname;
	const d2 = hostname.lastIndexOf('.', d1 - 1);
	if (d2 === -1) return hostname;
	const lastTwo = hostname.slice(d2 + 1);
	if (isTwoLabelPublicSuffix(lastTwo)) {
		if (d2 === 0) return hostname;
		const d3 = hostname.lastIndexOf('.', d2 - 1);
		return d3 === -1 ? hostname : hostname.slice(d3 + 1);
	}
	return lastTwo;
}

/**
 * Tracks hosts belonging to a popped-open ad-click tab (initial ad URL,
 * intermediate tracking redirects, and advertiser landing site) so 0xE5
 * transparent forwarding stays active across redirects and on-site browsing
 * until the user explicitly navigates away to an unrelated host.
 */
export class AdSessionTracker {
	#active = true;
	readonly #hosts = new Set<string>();

	constructor(initialUrl?: string) {
		if (initialUrl) this.#addUrl(initialUrl);
	}

	get active(): boolean {
		return this.#active;
	}

	get hosts(): ReadonlySet<string> {
		return this.#hosts;
	}

	#addUrl(rawUrl: string): void {
		const host = extractHostname(rawUrl);
		if (!host) return;
		this.#hosts.add(host);
		const base = registrableDomain(host);
		if (base) this.#hosts.add(base);
	}

	matchesUrl(rawUrl: string): boolean {
		const host = extractHostname(rawUrl);
		if (!host) return false;
		if (this.#hosts.has(host)) return true;
		const base = registrableDomain(host);
		return Boolean(base && this.#hosts.has(base));
	}

	recordRedirect(toUrl: string): void {
		if (!this.#active) return;
		this.#addUrl(toUrl);
	}

	recordPageNavigation(toUrl: string): boolean {
		if (!this.#active) return false;
		this.#addUrl(toUrl);
		return true;
	}

	checkUserNavigation(toUrl: string): boolean {
		if (!this.#active) return false;
		if (this.matchesUrl(toUrl)) {
			this.#addUrl(toUrl);
			return true;
		}
		this.#active = false;
		return false;
	}

	exit(): void {
		this.#active = false;
	}
}

// ---------------------------------------------------------------------------
// Wisp v2 and TLV wire helpers
// ---------------------------------------------------------------------------

function readU16LE(b: Uint8Array, off: number): number {
	return b[off] | (b[off + 1] << 8);
}

function writeU16LE(b: Uint8Array, off: number, v: number): void {
	b[off] = v & 0xff;
	b[off + 1] = (v >>> 8) & 0xff;
}

function readU32LE(b: Uint8Array, off: number): number {
	return (
		(b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0
	);
}

function writeU32LE(b: Uint8Array, off: number, v: number): void {
	b[off] = v & 0xff;
	b[off + 1] = (v >>> 8) & 0xff;
	b[off + 2] = (v >>> 16) & 0xff;
	b[off + 3] = (v >>> 24) & 0xff;
}

function buildWispPacket(
	type: number,
	streamId: number,
	payload: Uint8Array,
): Uint8Array {
	const out = new Uint8Array(5 + payload.byteLength);
	out[0] = type;
	writeU32LE(out, 1, streamId);
	out.set(payload, 5);
	return out;
}

function buildClientInfoPacket(): Uint8Array {
	// major(u8=2), minor(u8=0), ext 0xE5, len(u32 LE=2), ver(u8=1), flags(u8=0x03)
	const payload = new Uint8Array(2 + 5 + 2);
	payload[0] = 2;
	payload[1] = 0;
	payload[2] = EXT_TRANSPARENT_HTTP;
	writeU32LE(payload, 3, 2);
	payload[7] = EXT_VERSION;
	payload[8] = EXT_FLAGS;
	return buildWispPacket(WISP_INFO, 0, payload);
}

function serverInfoOffersTransparentHttp(payload: Uint8Array): boolean {
	if (payload.byteLength < 2) return false;
	const major = payload[0];
	if (major < 2) return false;
	let off = 2;
	while (off + 5 <= payload.byteLength) {
		const id = payload[off];
		const len = readU32LE(payload, off + 1);
		off += 5;
		if (off + len > payload.byteLength) return false;
		if (id === EXT_TRANSPARENT_HTTP) {
			return len === 0 || payload[off] >= EXT_VERSION;
		}
		off += len;
	}
	return false;
}

function buildConnectPacket(
	streamId: number,
	host: string,
	port: number,
): Uint8Array {
	const hostBytes = encodeAsciiOrUtf8(host);
	const payload = new Uint8Array(3 + hostBytes.byteLength);
	payload[0] = STREAM_HTTP;
	writeU16LE(payload, 1, port);
	payload.set(hostBytes, 3);
	return buildWispPacket(WISP_CONNECT, streamId, payload);
}

function buildClosePacket(streamId: number, reason: number): Uint8Array {
	const out = new Uint8Array(6);
	out[0] = WISP_CLOSE;
	writeU32LE(out, 1, streamId);
	out[5] = reason;
	return out;
}

const EMPTY_BYTES = new Uint8Array(0);

export function encodeTlvFrame(
	type: number,
	payload: Uint8Array = EMPTY_BYTES,
): Uint8Array {
	const out = new Uint8Array(5 + payload.byteLength);
	out[0] = type;
	writeU32LE(out, 1, payload.byteLength);
	out.set(payload, 5);
	return out;
}

let reqHeadScratch = new Uint8Array(4096);

function ensureReqHeadScratch(needed: number): Uint8Array {
	if (needed <= reqHeadScratch.byteLength) return reqHeadScratch;
	let nextLen = reqHeadScratch.byteLength;
	while (nextLen < needed) nextLen *= 2;
	const next = new Uint8Array(nextLen);
	next.set(reqHeadScratch);
	reqHeadScratch = next;
	return next;
}

function writeHeaderString(
	off: number,
	s: string,
	checkForbidden: boolean,
): number {
	const len = s.length;
	let buf = ensureReqHeadScratch(off + len);
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c >= 0x80) {
			if (checkForbidden) {
				for (let j = i; j < len; j++) {
					const d = s.charCodeAt(j);
					if (d === 0 || d === 10 || d === 13) return -1;
				}
			}
			buf = ensureReqHeadScratch(off + len * 3);
			const res = textEncoder.encodeInto(s, buf.subarray(off));
			return res.written;
		}
		if (checkForbidden && (c === 0 || c === 10 || c === 13)) return -1;
		buf[off + i] = c;
	}
	return len;
}

export function encodeReqHead(
	method: string,
	path: string,
	headers: RawHeaders,
	flags: number,
): Uint8Array {
	// TLV frame header: type(1) + payloadLen(u32 LE) + flags(1) + methodLen(1)
	let off = 7;
	const methodLen = writeHeaderString(off, method, false);
	if (methodLen === 0 || methodLen > 255)
		throw new RangeError('transparent HTTP method length out of range');
	reqHeadScratch[5] = flags;
	reqHeadScratch[6] = methodLen;
	off += methodLen;

	const pathLenPos = off;
	off += 2;
	const pathLen = writeHeaderString(off, path, false);
	if (pathLen > 0xffff)
		throw new RangeError('transparent HTTP path length out of range');
	writeU16LE(reqHeadScratch, pathLenPos, pathLen);
	off += pathLen;

	const headerCountPos = off;
	off += 2;
	let headerCount = 0;
	for (let i = 0; i < headers.length; i++) {
		if (headerCount >= MAX_HEADERS) break;
		const pair = headers[i];
		const name = pair[0];
		if (!name) continue;
		const value = pair[1];
		const hStart = off;
		const nameLen = writeHeaderString(off + 2, name, true);
		if (nameLen < 0 || nameLen > 0xffff) {
			off = hStart;
			continue;
		}
		const valStart = off + 2 + nameLen;
		const valLen = writeHeaderString(valStart + 2, value, true);
		if (valLen < 0 || valLen > 0xffff) {
			off = hStart;
			continue;
		}
		writeU16LE(reqHeadScratch, off, nameLen);
		writeU16LE(reqHeadScratch, valStart, valLen);
		off = valStart + 2 + valLen;
		headerCount++;
	}
	writeU16LE(reqHeadScratch, headerCountPos, headerCount);
	reqHeadScratch[0] = TLV_REQ_HEAD;
	writeU32LE(reqHeadScratch, 1, off - 5);
	return reqHeadScratch.slice(0, off);
}

export interface ParsedRespHead {
	flags: number;
	status: number;
	proto: string;
	headers: RawHeaders;
}

function decodeHeaderName(buf: Uint8Array, off: number, len: number): string {
	if (len <= 24) {
		let s = '';
		const main = len & ~3;
		let i = 0;
		for (; i < main; i += 4) {
			const b0 = buf[off + i];
			const b1 = buf[off + i + 1];
			const b2 = buf[off + i + 2];
			const b3 = buf[off + i + 3];
			if ((b0 | b1 | b2 | b3) >= 0x80) {
				return textDecoder.decode(buf.subarray(off, off + len));
			}
			s += String.fromCharCode(b0, b1, b2, b3);
		}
		for (; i < len; i++) {
			const c = buf[off + i];
			if (c >= 0x80) return textDecoder.decode(buf.subarray(off, off + len));
			s += String.fromCharCode(c);
		}
		return s;
	}
	return textDecoder.decode(buf.subarray(off, off + len));
}

export function parseRespHead(payload: Uint8Array): ParsedRespHead {
	if (payload.byteLength < 6)
		throw new Error('truncated transparent HTTP RESP_HEAD');
	let off = 0;
	const flags = payload[off++];
	const status = readU16LE(payload, off);
	off += 2;
	const protoLen = payload[off++];
	if (off + protoLen + 2 > payload.byteLength)
		throw new Error('truncated transparent HTTP RESP_HEAD proto');
	const proto = decodeHeaderName(payload, off, protoLen);
	off += protoLen;
	const count = readU16LE(payload, off);
	off += 2;
	const headers: RawHeaders = new Array(count);
	for (let i = 0; i < count; i++) {
		if (off + 2 > payload.byteLength)
			throw new Error('truncated transparent HTTP RESP_HEAD header name');
		const nl = readU16LE(payload, off);
		off += 2;
		if (off + nl + 2 > payload.byteLength)
			throw new Error('truncated transparent HTTP RESP_HEAD header value');
		const name = decodeHeaderName(payload, off, nl);
		off += nl;
		const vl = readU16LE(payload, off);
		off += 2;
		if (off + vl > payload.byteLength)
			throw new Error('truncated transparent HTTP RESP_HEAD header value body');
		const val = textDecoder.decode(payload.subarray(off, off + vl));
		off += vl;
		headers[i] = [name, val];
	}
	return { flags, status, proto, headers };
}

export function parseErrorFrame(payload: Uint8Array): {
	status: number;
	message: string;
} {
	// holyWisp HW_THTTP_ERROR (0x14): code(u16 LE) + msg[payload_len - 2]
	if (payload.byteLength < 2) return { status: 502, message: 'protocol error' };
	const status = readU16LE(payload, 0);
	const message = textDecoder.decode(payload.subarray(2));
	return { status, message };
}

const TLV_SHRINK_THRESHOLD = 65536;

/** Streaming TLV reassembler for frames split across or coalesced in DATA packets. */
export class TlvDecoder {
	#buf: Uint8Array = EMPTY_BYTES;
	#len = 0;

	push(chunk: Uint8Array): { type: number; payload: Uint8Array }[] {
		const chunkLen = chunk.byteLength;
		if (chunkLen === 0) return [];
		let buf: Uint8Array;
		let bufLen: number;
		let fromBuf = false;
		if (this.#len === 0) {
			if (chunkLen >= 5) {
				const len = readU32LE(chunk, 1);
				if (5 + len === chunkLen) {
					return [{ type: chunk[0], payload: chunk.subarray(5, chunkLen) }];
				}
			}
			buf = chunk;
			bufLen = chunkLen;
		} else {
			const needed = this.#len + chunkLen;
			if (needed > this.#buf.byteLength) {
				let cap = this.#buf.byteLength === 0 ? 1024 : this.#buf.byteLength;
				while (cap < needed) cap *= 2;
				const next = new Uint8Array(cap);
				next.set(this.#buf.subarray(0, this.#len), 0);
				this.#buf = next;
			}
			this.#buf.set(chunk, this.#len);
			this.#len = needed;
			buf = this.#buf;
			bufLen = needed;
			fromBuf = true;
		}
		const frames: { type: number; payload: Uint8Array }[] = [];
		let off = 0;
		while (off + 5 <= bufLen) {
			const type = buf[off];
			const len = readU32LE(buf, off + 1);
			if (off + 5 + len > bufLen) break;
			// Slice when backed by #buf so returned payloads stay detached across future writes
			const payload =
				!fromBuf && off + 5 + len === bufLen && frames.length === 0
					? buf.subarray(off + 5, off + 5 + len)
					: buf.slice(off + 5, off + 5 + len);
			frames.push({ type, payload });
			off += 5 + len;
		}
		const rem = bufLen - off;
		if (rem === 0) {
			this.#len = 0;
			if (this.#buf.byteLength > TLV_SHRINK_THRESHOLD) {
				this.#buf = EMPTY_BYTES;
			}
		} else if (!fromBuf) {
			if (rem > this.#buf.byteLength) {
				let cap = this.#buf.byteLength === 0 ? 1024 : this.#buf.byteLength;
				while (cap < rem) cap *= 2;
				this.#buf = new Uint8Array(cap);
			}
			this.#buf.set(buf.subarray(off, bufLen), 0);
			this.#len = rem;
		} else if (off > 0) {
			this.#buf.copyWithin(0, off, bufLen);
			this.#len = rem;
		}
		return frames;
	}
}

// ---------------------------------------------------------------------------
// Request body & header helpers
// ---------------------------------------------------------------------------

interface PreparedBody {
	send: Uint8Array | ReadableStream<Uint8Array> | null;
	retry: BodyInit | null;
	contentType: string | null;
}

async function prepareBody(body: BodyInit | null): Promise<PreparedBody> {
	if (body === null || body === undefined) {
		return { send: null, retry: null, contentType: null };
	}
	if (body instanceof Uint8Array) {
		return { send: body, retry: body, contentType: null };
	}
	if (body instanceof ArrayBuffer) {
		const bytes = new Uint8Array(body);
		return { send: bytes, retry: bytes, contentType: null };
	}
	if (ArrayBuffer.isView(body)) {
		const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
		return { send: bytes, retry: bytes, contentType: null };
	}
	if (typeof body === 'string') {
		const bytes = encodeAsciiOrUtf8(body);
		return {
			send: bytes,
			retry: body,
			contentType: 'text/plain;charset=UTF-8',
		};
	}
	if (body instanceof ReadableStream) {
		const [a, b] = body.tee();
		return { send: a, retry: b, contentType: null };
	}
	const req = new Request('https://thttp.invalid/', { method: 'POST', body });
	const bytes = new Uint8Array(await req.arrayBuffer());
	return {
		send: bytes,
		retry: bytes,
		contentType: req.headers.get('content-type'),
	};
}

function lowerHeaderName(name: string): string {
	switch (name) {
		case 'Accept':
		case 'accept':
			return 'accept';
		case 'Accept-Encoding':
		case 'accept-encoding':
			return 'accept-encoding';
		case 'Accept-Language':
		case 'accept-language':
			return 'accept-language';
		case 'Authorization':
		case 'authorization':
			return 'authorization';
		case 'Cache-Control':
		case 'cache-control':
			return 'cache-control';
		case 'Connection':
		case 'connection':
			return 'connection';
		case 'Content-Length':
		case 'content-length':
			return 'content-length';
		case 'Content-Type':
		case 'content-type':
			return 'content-type';
		case 'Cookie':
		case 'cookie':
			return 'cookie';
		case 'Host':
		case 'host':
			return 'host';
		case 'Origin':
		case 'origin':
			return 'origin';
		case 'Referer':
		case 'referer':
			return 'referer';
		case 'User-Agent':
		case 'user-agent':
			return 'user-agent';
		default:
			return name.toLowerCase();
	}
}

function buildTransparentHeaders(
	method: string,
	headers: RawHeaders,
	contentType: string | null,
	body: Uint8Array | ReadableStream<Uint8Array> | null,
): RawHeaders {
	const canDecode = typeof DecompressionStream === 'function';
	const out: RawHeaders = [];
	let hasAgent = false;
	let hasType = false;
	let hasLength = false;
	let hasAcceptEncoding = false;

	for (const [name, value] of headers) {
		const lower = lowerHeaderName(name);
		if (
			lower === NETWORK_PARTITION ||
			lower === REQUEST_QUEUE ||
			isHopByHop(lower)
		) {
			continue;
		}
		if (lower === 'accept-encoding') {
			if (canDecode) {
				out.push([name, 'gzip, deflate']);
				hasAcceptEncoding = true;
			}
			continue;
		}
		if (lower === 'user-agent') hasAgent = true;
		else if (lower === 'content-type') hasType = true;
		else if (lower === 'content-length') hasLength = true;
		out.push([name, value]);
	}

	if (!hasAcceptEncoding && canDecode)
		out.push(['accept-encoding', 'gzip, deflate']);
	if (!hasAgent && typeof navigator !== 'undefined' && navigator.userAgent)
		out.push(['user-agent', navigator.userAgent]);
	if (!hasType && contentType) out.push(['content-type', contentType]);
	if (!hasLength) {
		if (body instanceof Uint8Array)
			out.push(['content-length', String(body.byteLength)]);
		else if (
			body === null &&
			(method === 'POST' ||
				method === 'PUT' ||
				(method.length === 4 &&
					(method.charCodeAt(0) | 32) === 112 &&
					(method.charCodeAt(1) | 32) === 111 &&
					(method.charCodeAt(2) | 32) === 115 &&
					(method.charCodeAt(3) | 32) === 116) ||
				(method.length === 3 &&
					(method.charCodeAt(0) | 32) === 112 &&
					(method.charCodeAt(1) | 32) === 117 &&
					(method.charCodeAt(2) | 32) === 116))
		)
			out.push(['content-length', '0']);
	}
	return out;
}

function httpVersionFromProto(proto: string): string {
	if (proto === 'h2') return '2';
	if (proto === 'h3') return '3';
	if (proto.length === 2 && (proto.charCodeAt(0) | 32) === 104) {
		const c1 = proto.charCodeAt(1);
		if (c1 === 51) return '3';
		if (c1 === 50) return '2';
	}
	return '1.1';
}

function contentEncodingOf(headers: RawHeaders): 'gzip' | 'deflate' | null {
	let encoding: 'gzip' | 'deflate' | null = null;
	let sawEncoding = false;
	for (let i = 0; i < headers.length; i++) {
		const header = headers[i];
		const name = header[0];
		if (
			name.length === 16 &&
			(name === 'content-encoding' ||
				name === 'Content-Encoding' ||
				((name.charCodeAt(0) | 32) === 99 &&
					name.toLowerCase() === 'content-encoding'))
		) {
			if (sawEncoding) return null; // multiple encodings: leave untouched
			sawEncoding = true;
			const raw = header[1];
			if (raw === 'gzip') {
				encoding = 'gzip';
			} else if (raw === 'deflate') {
				encoding = 'deflate';
			} else if (raw === 'br' || raw === 'identity' || raw === 'zstd') {
				encoding = null;
			} else {
				let s = 0;
				let e = raw.length;
				while (s < e) {
					const c = raw.charCodeAt(s);
					if (c !== 32 && (c < 9 || c > 13) && c !== 160 && c !== 0xfeff) break;
					s++;
				}
				while (e > s) {
					const c = raw.charCodeAt(e - 1);
					if (c !== 32 && (c < 9 || c > 13) && c !== 160 && c !== 0xfeff) break;
					e--;
				}
				const n = e - s;
				if (
					n === 4 &&
					(raw.charCodeAt(s) | 32) === 103 &&
					(raw.charCodeAt(s + 1) | 32) === 122 &&
					(raw.charCodeAt(s + 2) | 32) === 105 &&
					(raw.charCodeAt(s + 3) | 32) === 112
				) {
					encoding = 'gzip';
				} else if (
					n === 6 &&
					(raw.charCodeAt(s) | 32) === 120 &&
					raw.charCodeAt(s + 1) === 45 &&
					(raw.charCodeAt(s + 2) | 32) === 103 &&
					(raw.charCodeAt(s + 3) | 32) === 122 &&
					(raw.charCodeAt(s + 4) | 32) === 105 &&
					(raw.charCodeAt(s + 5) | 32) === 112
				) {
					encoding = 'gzip';
				} else if (
					n === 7 &&
					(raw.charCodeAt(s) | 32) === 100 &&
					(raw.charCodeAt(s + 1) | 32) === 101 &&
					(raw.charCodeAt(s + 2) | 32) === 102 &&
					(raw.charCodeAt(s + 3) | 32) === 108 &&
					(raw.charCodeAt(s + 4) | 32) === 97 &&
					(raw.charCodeAt(s + 5) | 32) === 116 &&
					(raw.charCodeAt(s + 6) | 32) === 101
				) {
					encoding = 'deflate';
				}
			}
		}
	}
	return encoding;
}

// ---------------------------------------------------------------------------
// Fallback sentinel and active stream state
// ---------------------------------------------------------------------------

class FallbackToBase extends Error {
	readonly blockedHost: boolean;
	constructor(reason: string, blockedHost = false) {
		super(reason);
		this.blockedHost = blockedHost;
	}
}

interface ActiveStream {
	id: number;
	host: string;
	method: string;
	decoder: TlvDecoder;
	headSeen: boolean;
	errorSeen: boolean;
	ended: boolean;
	encodedBytes: number;
	resolveHead: (response: TransferrableResponse) => void;
	rejectHead: (error: unknown) => void;
	bodyController: ReadableStreamDefaultController<Uint8Array> | null;
	abortCleanup?: () => void;
}

// ---------------------------------------------------------------------------
// TransparentHttpTransport
// ---------------------------------------------------------------------------

export default class TransparentHttpTransport implements ProxyTransport {
	readonly base: ProxyTransport;
	readonly #wispUrl: string;
	readonly #matchesDomain: (hostname: string) => boolean;
	readonly #handshakeTimeoutMs: number;

	#ws: WebSocket | null = null;
	#ready: Promise<WebSocket> | null = null;
	#nextStreamId = 1;
	#streams = new Map<number, ActiveStream>();
	/** epoch ms until which 0xE5 is known unavailable on this relay */
	#unsupportedUntil = 0;
	/** hosts the server refused with CLOSE 0x48 -> epoch ms expiry */
	#refusedHosts = new Map<string, number>();

	constructor(base: ProxyTransport, options: TransparentHttpOptions) {
		this.base = base;
		this.#wispUrl = options.wisp;
		this.#matchesDomain = compileDomainMatcher(options.domains);
		this.#handshakeTimeoutMs =
			options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
	}

	get fieldSupport(): {
		priority?: boolean;
		partition?: string;
		httpVersion?: boolean;
		acceptEncoding?: string;
	} {
		const inner = (
			this.base as {
				fieldSupport?: {
					priority?: boolean;
					partition?: string;
					httpVersion?: boolean;
					acceptEncoding?: string;
				};
			}
		).fieldSupport;
		const out: {
			priority?: boolean;
			partition?: string;
			httpVersion?: boolean;
			acceptEncoding?: string;
		} = { priority: !!inner?.priority };
		if (inner?.partition) out.partition = inner.partition;
		if (inner?.httpVersion) out.httpVersion = true;
		if (inner?.acceptEncoding) out.acceptEncoding = inner.acceptEncoding;
		return out;
	}

	get ready(): boolean {
		return this.base.ready;
	}
	set ready(value: boolean) {
		this.base.ready = value;
	}

	init(): Promise<void> {
		return this.base.init();
	}

	async meta(): Promise<void> {
		await (this.base as { meta?: () => Promise<void> }).meta?.();
	}

	/** WebSockets always stay on the underlying E2E encrypted transport. */
	connect(...args: Parameters<ProxyTransport['connect']>) {
		return this.base.connect(...args);
	}

	/** Close the transparent Wisp socket (e.g. on bfcache restore / connectionLost). */
	close(): void {
		this.#unsupportedUntil = 0;
		this.#refusedHosts.clear();
		this.#dropSocket(new FallbackToBase('transparent connection reset'));
	}

	onConnectionLost(): void {
		this.close();
	}

	async request(
		remote: URL,
		method: string,
		body: BodyInit | null,
		headers: RawHeaders,
		signal: AbortSignal | undefined,
	): Promise<TransferrableResponse> {
		const isHttps = remote.protocol === 'https:';
		const isHttp = remote.protocol === 'http:';
		if ((!isHttps && !isHttp) || !this.#matchesDomain(remote.hostname)) {
			return this.base.request(remote, method, body, headers, signal);
		}

		const now = Date.now();
		if (now < this.#unsupportedUntil) {
			return this.base.request(remote, method, body, headers, signal);
		}
		const normHost = normalizeHost(remote.hostname);
		const refusedUntil = this.#refusedHosts.get(normHost);
		if (refusedUntil !== undefined) {
			if (now < refusedUntil) {
				return this.base.request(remote, method, body, headers, signal);
			}
			this.#refusedHosts.delete(normHost);
		}

		const prepared = await prepareBody(body);
		try {
			return await this.#transparentRequest(
				remote,
				normHost,
				isHttps,
				method,
				prepared,
				headers,
				signal,
			);
		} catch (error) {
			if (error instanceof FallbackToBase) {
				if (error.blockedHost) {
					this.#refusedHosts.set(normHost, Date.now() + REFUSED_HOST_TTL_MS);
				}
				if (transportLog.on) {
					logTransport(
						`transparent HTTP fallback for ${remote.origin}: ${error.message}`,
					);
				}
				return this.base.request(
					remote,
					method,
					prepared.retry,
					headers,
					signal,
				);
			}
			// Release tee'd fallback branch if unused.
			if (prepared.retry instanceof ReadableStream && !prepared.retry.locked) {
				prepared.retry.cancel().catch(() => {});
			}
			throw error;
		}
	}

	async #ensureSocket(): Promise<WebSocket> {
		if (this.#ws && this.#ws.readyState === WebSocket.OPEN) return this.#ws;
		if (this.#ready) return this.#ready;

		const opening = new Promise<WebSocket>((resolve, reject) => {
			let settled = false;
			let ws: WebSocket;
			try {
				ws = new WebSocket(this.#wispUrl, ['wisp-v2']);
			} catch (error) {
				this.#unsupportedUntil = Date.now() + UNSUPPORTED_RETRY_MS;
				reject(new FallbackToBase(`WebSocket open failed: ${String(error)}`));
				return;
			}
			ws.binaryType = 'arraybuffer';

			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				this.#unsupportedUntil = Date.now() + UNSUPPORTED_RETRY_MS;
				try {
					ws.close();
				} catch {
					// ignore
				}
				reject(new FallbackToBase('Wisp v2 0xE5 handshake timed out'));
			}, this.#handshakeTimeoutMs);

			const failHandshake = (reason: string, markUnsupported: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (markUnsupported) {
					this.#unsupportedUntil = Date.now() + UNSUPPORTED_RETRY_MS;
				}
				if (this.#ws === ws) this.#ws = null;
				try {
					ws.close();
				} catch {
					// ignore
				}
				reject(new FallbackToBase(reason));
			};

			ws.onmessage = (event) => {
				const data =
					event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : null;
				if (!data || data.byteLength < 5) return;

				if (!settled) {
					const pktType = data[0];
					if (pktType === WISP_INFO) {
						const payload = data.subarray(5);
						if (!serverInfoOffersTransparentHttp(payload)) {
							failHandshake('relay does not advertise 0xE5', true);
							return;
						}
						try {
							ws.send(buildClientInfoPacket());
						} catch (error) {
							failHandshake(
								`failed to send client INFO: ${String(error)}`,
								false,
							);
							return;
						}
						settled = true;
						clearTimeout(timer);
						this.#ws = ws;
						wispNote('info', 'transparent HTTP/S (0xE5) negotiated');
						resolve(ws);
						return;
					}
					if (pktType === WISP_CONTINUE) {
						// Wisp v1 server (sent CONTINUE without INFO): no 0xE5 support.
						failHandshake('relay speaks Wisp v1 (no 0xE5)', true);
						return;
					}
					return;
				}

				this.#onPacket(data);
			};

			ws.onerror = () => {
				if (!settled) {
					failHandshake('Wisp WebSocket error during 0xE5 handshake', true);
				}
			};

			ws.onclose = () => {
				if (!settled) {
					failHandshake('Wisp WebSocket closed during 0xE5 handshake', true);
					return;
				}
				if (this.#ws === ws) {
					this.#dropSocket(
						new FallbackToBase('transparent Wisp connection closed'),
					);
				}
			};
		});

		this.#ready = opening.finally(() => {
			if (this.#ready === opening) this.#ready = null;
		});
		return this.#ready;
	}

	#dropSocket(error: Error): void {
		const ws = this.#ws;
		this.#ws = null;
		if (ws) {
			ws.onmessage = null;
			ws.onerror = null;
			ws.onclose = null;
			try {
				if (
					ws.readyState === WebSocket.OPEN ||
					ws.readyState === WebSocket.CONNECTING
				) {
					ws.close();
				}
			} catch {
				// ignore
			}
		}
		for (const stream of this.#streams.values()) {
			try {
				stream.abortCleanup?.();
			} catch {
				// isolate abort listener cleanup failure
			}
			if (!stream.headSeen) {
				stream.rejectHead(error);
			} else if (!stream.ended) {
				stream.ended = true;
				try {
					stream.bodyController?.error(error);
				} catch {
					// stream already closed/errored
				}
			}
		}
		this.#streams.clear();
	}

	async #transparentRequest(
		remote: URL,
		normHost: string,
		isHttps: boolean,
		method: string,
		prepared: PreparedBody,
		headers: RawHeaders,
		signal: AbortSignal | undefined,
	): Promise<TransferrableResponse> {
		if (signal?.aborted) {
			throw signal.reason ?? new DOMException('Aborted', 'AbortError');
		}

		const ws = await this.#ensureSocket();
		if (signal?.aborted) {
			throw signal.reason ?? new DOMException('Aborted', 'AbortError');
		}

		const streamId = this.#nextStreamId++;
		if (this.#nextStreamId > 0x7fffffff) this.#nextStreamId = 1;

		const port = Number(remote.port) || (isHttps ? 443 : 80);
		const path = `${remote.pathname || '/'}${remote.search}`;
		const outHeaders = buildTransparentHeaders(
			method,
			headers,
			prepared.contentType,
			prepared.send,
		);
		const hasBody =
			prepared.send !== null &&
			!(prepared.send instanceof Uint8Array && prepared.send.byteLength === 0);
		const reqFlags =
			(isHttps ? REQ_FLAG_HTTPS : 0) | (hasBody ? 0 : REQ_FLAG_END_STREAM);

		let resolveHead!: (res: TransferrableResponse) => void;
		let rejectHead!: (err: unknown) => void;
		const headPromise = new Promise<TransferrableResponse>((res, rej) => {
			resolveHead = res;
			rejectHead = rej;
		});

		const stream: ActiveStream = {
			id: streamId,
			host: normHost,
			method,
			decoder: new TlvDecoder(),
			headSeen: false,
			errorSeen: false,
			ended: false,
			encodedBytes: 0,
			resolveHead,
			rejectHead,
			bodyController: null,
		};
		this.#streams.set(streamId, stream);

		if (signal) {
			const onAbort = () => {
				const err = signal.reason ?? new DOMException('Aborted', 'AbortError');
				this.#abortStream(stream, err);
			};
			if (signal.aborted) {
				onAbort();
				return headPromise;
			}
			signal.addEventListener('abort', onAbort, { once: true });
			stream.abortCleanup = () => signal.removeEventListener('abort', onAbort);
		}

		try {
			ws.send(buildConnectPacket(streamId, normHost, port));
			ws.send(
				buildWispPacket(
					WISP_DATA,
					streamId,
					encodeReqHead(method, path, outHeaders, reqFlags),
				),
			);
			if (hasBody) {
				void this.#sendBody(ws, stream, prepared.send!);
			}
		} catch (error) {
			this.#streams.delete(streamId);
			stream.abortCleanup?.();
			throw new FallbackToBase(
				`failed to send transparent request: ${String(error)}`,
			);
		}

		const response = await headPromise;
		// Response head arrived over 0x04; release any tee'd fallback branch.
		if (prepared.retry instanceof ReadableStream && !prepared.retry.locked) {
			prepared.retry.cancel().catch(() => {});
		}
		return response;
	}

	async #sendBody(
		ws: WebSocket,
		stream: ActiveStream,
		body: Uint8Array | ReadableStream<Uint8Array>,
	): Promise<void> {
		try {
			if (body instanceof Uint8Array) {
				for (let off = 0; off < body.byteLength; off += BODY_CHUNK_SIZE) {
					if (stream.ended || ws.readyState !== WebSocket.OPEN) return;
					const slice = body.subarray(
						off,
						Math.min(off + BODY_CHUNK_SIZE, body.byteLength),
					);
					ws.send(
						buildWispPacket(
							WISP_DATA,
							stream.id,
							encodeTlvFrame(TLV_REQ_BODY, slice),
						),
					);
				}
			} else {
				const reader = body.getReader();
				try {
					for (;;) {
						if (stream.ended || ws.readyState !== WebSocket.OPEN) {
							await reader.cancel().catch(() => {});
							return;
						}
						const { value, done } = await reader.read();
						if (done) break;
						if (!value || value.byteLength === 0) continue;
						for (let off = 0; off < value.byteLength; off += BODY_CHUNK_SIZE) {
							if (stream.ended || ws.readyState !== WebSocket.OPEN) {
								await reader.cancel().catch(() => {});
								return;
							}
							const slice = value.subarray(
								off,
								Math.min(off + BODY_CHUNK_SIZE, value.byteLength),
							);
							ws.send(
								buildWispPacket(
									WISP_DATA,
									stream.id,
									encodeTlvFrame(TLV_REQ_BODY, slice),
								),
							);
						}
					}
				} finally {
					reader.releaseLock();
				}
			}
			if (!stream.ended && ws.readyState === WebSocket.OPEN) {
				ws.send(
					buildWispPacket(WISP_DATA, stream.id, encodeTlvFrame(TLV_REQ_END)),
				);
			}
		} catch (error) {
			if (!stream.ended) {
				this.#abortStream(stream, error);
			}
		}
	}

	#abortStream(stream: ActiveStream, error: unknown): void {
		if (stream.ended) return;
		stream.ended = true;
		stream.abortCleanup?.();
		this.#streams.delete(stream.id);
		if (this.#ws && this.#ws.readyState === WebSocket.OPEN) {
			try {
				this.#ws.send(buildClosePacket(stream.id, CLOSE_VOLUNTARY));
			} catch {
				// ignore
			}
		}
		if (!stream.headSeen) {
			stream.rejectHead(error);
		} else {
			try {
				stream.bodyController?.error(error);
			} catch {
				// ignore
			}
		}
	}

	#onPacket(data: Uint8Array): void {
		const type = data[0];
		const streamId = readU32LE(data, 1);
		const payload = data.subarray(5);

		if (type === WISP_CONTINUE) return;

		const stream = this.#streams.get(streamId);
		if (!stream) return;

		if (type === WISP_DATA) {
			const frames = stream.decoder.push(payload);
			for (const frame of frames) {
				if (stream.ended) break;
				this.#onTlvFrame(stream, frame.type, frame.payload);
			}
			return;
		}

		if (type === WISP_CLOSE) {
			const reason = payload.byteLength >= 1 ? payload[0] : 0;
			stream.abortCleanup?.();
			this.#streams.delete(streamId);

			if (!stream.headSeen) {
				stream.ended = true;
				if (!stream.errorSeen) {
					stream.rejectHead(
						new FallbackToBase(
							reason === CLOSE_BLOCKED
								? `relay closed 0x04 stream with 0x48 for ${stream.host}`
								: `transparent HTTP stream closed before response head (0x${reason.toString(16)})`,
							reason === CLOSE_BLOCKED,
						),
					);
				}
				return;
			}

			if (!stream.ended) {
				stream.ended = true;
				try {
					if (reason === CLOSE_VOLUNTARY) {
						stream.bodyController?.close();
					} else {
						stream.bodyController?.error(
							new Error(
								`transparent HTTP stream closed mid-body (0x${reason.toString(16)})`,
							),
						);
					}
				} catch {
					// already closed/errored
				}
			}
		}
	}

	#onTlvFrame(stream: ActiveStream, type: number, payload: Uint8Array): void {
		if (type === TLV_RESP_HEAD) {
			if (stream.headSeen) return;
			let head: ParsedRespHead;
			try {
				head = parseRespHead(payload);
			} catch (error) {
				this.#abortStream(stream, error);
				return;
			}
			stream.headSeen = true;
			const isNullBodyStatus =
				head.status === 101 ||
				head.status === 204 ||
				head.status === 205 ||
				head.status === 304;
			const endOnHead =
				isNullBodyStatus || (head.flags & RESP_FLAG_END_STREAM) !== 0;

			if (isNullBodyStatus) {
				stream.ended = true;
				stream.abortCleanup?.();
				this.#streams.delete(stream.id);
				const response: TransferrableResponse & {
					httpVersion?: string;
					encodedBytes?: () => number | undefined;
				} = {
					body: null as unknown as ReadableStream<Uint8Array>,
					headers: head.headers,
					status: head.status,
					statusText: '',
					httpVersion: httpVersionFromProto(head.proto),
					encodedBytes: () => stream.encodedBytes,
				};
				if (transportLog.on) {
					logTransport(
						`transparent HTTP/S (${head.proto || 'http/1.1'}) ${stream.method} ${stream.host} -> ${head.status}`,
					);
				}
				stream.resolveHead(response);
				return;
			}

			const rawStream = new ReadableStream<Uint8Array>({
				start: (controller) => {
					stream.bodyController = controller;
					if (endOnHead) {
						stream.ended = true;
						stream.abortCleanup?.();
						this.#streams.delete(stream.id);
						controller.close();
					}
				},
				cancel: () => {
					if (!stream.ended) {
						stream.ended = true;
						stream.abortCleanup?.();
						this.#streams.delete(stream.id);
						if (this.#ws && this.#ws.readyState === WebSocket.OPEN) {
							try {
								this.#ws.send(buildClosePacket(stream.id, CLOSE_VOLUNTARY));
							} catch {
								// ignore
							}
						}
					}
				},
			});

			let responseBody: ReadableStream<Uint8Array> = rawStream;
			const encoding =
				!endOnHead &&
				!(
					stream.method === 'HEAD' ||
					(stream.method.length === 4 &&
						(stream.method.charCodeAt(0) | 32) === 104 &&
						(stream.method.charCodeAt(1) | 32) === 101 &&
						(stream.method.charCodeAt(2) | 32) === 97 &&
						(stream.method.charCodeAt(3) | 32) === 100)
				) &&
				head.status !== 204 &&
				head.status !== 205 &&
				head.status !== 304 &&
				typeof DecompressionStream === 'function'
					? contentEncodingOf(head.headers)
					: null;
			if (encoding) {
				responseBody = rawStream.pipeThrough(
					new DecompressionStream(encoding) as unknown as ReadableWritablePair<
						Uint8Array,
						Uint8Array
					>,
				);
			}

			const response: TransferrableResponse & {
				httpVersion?: string;
				encodedBytes?: () => number | undefined;
			} = {
				body: responseBody,
				headers: head.headers,
				status: head.status,
				statusText: '',
				httpVersion: httpVersionFromProto(head.proto),
				encodedBytes: () => stream.encodedBytes,
			};

			if (transportLog.on) {
				logTransport(
					`transparent HTTP/S (${head.proto || 'http/1.1'}) ${stream.method} ${stream.host} -> ${head.status}`,
				);
			}
			stream.resolveHead(response);
			return;
		}

		if (type === TLV_RESP_BODY) {
			if (!stream.headSeen || stream.ended) return;
			stream.encodedBytes += payload.byteLength;
			if (payload.byteLength > 0) {
				try {
					stream.bodyController?.enqueue(payload);
				} catch {
					// stream cancelled
				}
			}
			return;
		}

		if (type === TLV_RESP_END) {
			if (!stream.headSeen || stream.ended) return;
			stream.ended = true;
			stream.abortCleanup?.();
			this.#streams.delete(stream.id);
			try {
				stream.bodyController?.close();
			} catch {
				// already closed
			}
			return;
		}

		if (type === TLV_ERROR) {
			const { status, message } = parseErrorFrame(payload);
			stream.errorSeen = true;
			stream.ended = true;
			stream.abortCleanup?.();
			this.#streams.delete(stream.id);
			const err = new Error(
				`transparent HTTP error ${status}: ${message || 'upstream error'}`,
			);
			if (!stream.headSeen) {
				stream.rejectHead(err);
			} else {
				try {
					stream.bodyController?.error(err);
				} catch {
					// already closed/errored
				}
			}
		}
	}
}
