/**
 * Shared STomp Page Bundle v1 binary wire codec (`src/edgeBundleWire.ts`).
 *
 * Used by both Worker mode (`src/vdom/EdgeBundleClient.ts`) and Service Worker
 * mode (`src/server/edgeBundle.ts`). Never imported by `src/inject/`.
 *
 * Matches the locked Page Bundle v1 little-endian XOR-obfuscated wire format
 * implemented by `rust/stomp-edge` (`libstomp_edge.so`) and `holyWisp`.
 */

import { fnv1a64UrlHash } from './edgeBundleHash';

export { fnv1a64UrlHash };

const EMPTY_BYTES = new Uint8Array(0);

export const PB_WIRE_VERSION = 1;
export const PB_KEY_LEN = 16;
export const PB_RESP_XOR_MASK = 0x5a;
export const PB_MAX_REQ_BYTES = 2 * 1024 * 1024;
export const PB_DEFAULT_ENDPOINT = '/_pb';
export const PB_ALT_ENDPOINT = '/stomp/pb';
export const PB_WISP_STREAM_TYPE = 0x05;
export const PB_WISP_EXT_TYPE = 0xe7;

export const PB_FLAG = {
	JS: 1 << 0,
	CSS: 1 << 1,
	FONTS: 1 << 2,
	ICONS: 1 << 3,
	SCOPE_CSS: 1 << 4,
	SSR: 1 << 5,
	/** Client can decode `PB_ENCODING_BROTLI` entries (docs/page-bundle-compression.md). */
	BROTLI: 1 << 6,
	/** Client can decode `PB_ENCODING_GZIP` entries when Brotli is unavailable. */
	GZIP: 1 << 7,
} as const;

export const PB_DEFAULT_FLAGS =
	PB_FLAG.JS | PB_FLAG.CSS | PB_FLAG.FONTS | PB_FLAG.ICONS;

export const PB_ENTRY_TYPE = {
	HTML: 0x01,
	CSS: 0x02,
	JS: 0x03,
	FONT: 0x04,
	ICON: 0x05,
	CACHE_HIT_ACK: 0x06,
	MANIFEST: 0x07,
	DOM_SNAPSHOT: 0x09,
	STATE_HYDRATE: 0x0a,
	WASM_HEAP: 0x0b,
	WS_HANDOFF: 0x0c,
	/** Ready-state marker (see src/readyStateWire.ts). Id 0x08 stays free. */
	READY_STATE: 0x0d,
	TRAILER: 0xff,
} as const;

export const ENTRY_MANIFEST = PB_ENTRY_TYPE.MANIFEST;
export const ENTRY_DOM_SNAPSHOT = PB_ENTRY_TYPE.DOM_SNAPSHOT;
export const ENTRY_STATE_HYDRATE = PB_ENTRY_TYPE.STATE_HYDRATE;
export const ENTRY_WASM_HEAP = PB_ENTRY_TYPE.WASM_HEAP;
export const ENTRY_WS_HANDOFF = PB_ENTRY_TYPE.WS_HANDOFF;
export const ENTRY_READY_STATE = PB_ENTRY_TYPE.READY_STATE;

export type PageBundleEntryType =
	(typeof PB_ENTRY_TYPE)[keyof typeof PB_ENTRY_TYPE];

export const PB_ENCODING_RAW = 0;
/** Payload is a Gzip stream. */
export const PB_ENCODING_GZIP = 1;
/** Payload is a Brotli stream. */
export const PB_ENCODING_BROTLI = 2;
/** Most bytes one entry may inflate to; a larger stream is a decompression bomb. */
export const PB_MAX_DECODED_ENTRY_BYTES = 32 * 1024 * 1024;

const U64_MASK = 0xffffffffffffffffn;

const textEncoder = new TextEncoder();

function encodeAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len === 0) return EMPTY_BYTES;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return textEncoder.encode(text);
			out[i] = c;
		}
		return out;
	}
	return textEncoder.encode(text);
}
const textDecoder = new TextDecoder();

export interface PageBundleRequestInput {
	url: string;
	method?: string;
	flags?: number;
	headers?: ReadonlyArray<readonly [string, string]> | Record<string, string>;
	cacheHashes?: ReadonlyArray<bigint>;
	body?: Uint8Array | string;
	/** Optional explicit 16-byte XOR key (defaults to cryptographically random). */
	key?: Uint8Array;
	/** Optional AbortSignal for HTTP POST / Wisp stream cancellation. */
	signal?: AbortSignal;
	/** Override transport mode for this request. */
	transport?: 'http' | 'wisp';
	/** Override endpoint for this HTTP request (defaults to client endpoint `/_pb`). */
	endpoint?: string;
	/** Skip appending client cache manifest hashes for this request. */
	bypassCacheManifest?: boolean;
}

export interface EncodedPageBundleRequest {
	bytes: Uint8Array;
	key: Uint8Array;
	responseKey: Uint8Array;
}

export interface PageBundleTrailerStats {
	totalEntries: number;
	edgeElapsedMs: number;
	skippedCached: number;
}

export interface PageBundleEntry {
	entryType: PageBundleEntryType | number;
	encoding: number;
	status: number;
	urlHash: bigint;
	finalUrl: string;
	contentType: string;
	headers: Array<[string, string]>;
	payload: Uint8Array;
	trailer?: PageBundleTrailerStats;
}

export interface DomSnapshotPayload {
	version: 1;
	html: string;
	title: string;
	finalUrl: string;
	themeColor?: string;
	colorScheme?: string;
	executedScripts: string[];
	inlineStyles: string[];
	ssrNodeCount: number;
}

export interface SerializedPendingTimer {
	kind: 'timeout' | 'interval';
	delayMs: number;
	remainingMs: number;
	callbackSource?: string;
	args?: unknown[];
}

export interface SsrExecutionStats {
	ssrMs: number;
	scriptsExecuted: number;
	domMutations: number;
	abortedByBudget?: boolean;
}

export interface StateHydratePayload {
	version: 1;
	executedScripts: string[];
	globals: Record<string, unknown>;
	storage: {
		localStorage: Record<string, string>;
		sessionStorage: Record<string, string>;
	};
	cookies: string[];
	pendingTimers: SerializedPendingTimer[];
	/** Optional 2-pass cyclic heap + AST-lifted closure + DOM listener snapshot. */
	heap?: unknown;
	stats: SsrExecutionStats;
}

export interface DecodedPageBundleRequest {
	key: Uint8Array;
	responseKey: Uint8Array;
	version: number;
	flags: number;
	url: string;
	method: string;
	headers: Array<[string, string]>;
	cacheHashes: bigint[];
	body: Uint8Array;
}

export interface WasmHeapWireListener {
	nodeId: number;
	eventType: string;
	closurePtr: number;
}

export interface WasmHeapWirePayload {
	version: 1;
	wasmBinary: Uint8Array;
	wasmHash: bigint;
	heapTop: number;
	heapBytes: Uint8Array;
	listeners: WasmHeapWireListener[];
	debugInfo?: unknown;
}

export interface WsHandoffFrame {
	opcode: number;
	/** UTF-8 text for opcode 1, or base64 for binary opcode 2. */
	data?: string;
	encoding?: 'base64';
	/** Close status code when opcode === 8. */
	code?: number;
	/** Close reason when opcode === 8. */
	reason?: string;
}

export interface WsHandoffPayload {
	token: string;
	url: string;
	origin: string;
	protocol: string;
	bufferedFrames: WsHandoffFrame[];
	ttlMs: number;
}

export interface PageBundleDecodeResult {
	entries: PageBundleEntry[];
	htmlEntry: PageBundleEntry | null;
	domSnapshotEntry: PageBundleEntry | null;
	stateHydrateEntry: PageBundleEntry | null;
	wasmHeapEntry: PageBundleEntry | null;
	wsHandoffEntries: PageBundleEntry[];
	trailer: PageBundleTrailerStats | null;
}

export interface CachedManifestRecord {
	hash: bigint;
	url?: string;
	entryType?: number;
	contentType?: string;
	updatedAt: number;
}

/**
 * Derive response XOR key `R[j] = K[j] ^ 0x5A`.
 */
export function deriveResponseKey(reqKey: Uint8Array): Uint8Array {
	if (reqKey.length !== PB_KEY_LEN) {
		throw new RangeError(
			`Expected ${PB_KEY_LEN}-byte key, got ${reqKey.length}`,
		);
	}
	const out = new Uint8Array(PB_KEY_LEN);
	for (let i = 0; i < PB_KEY_LEN; i++) {
		out[i] = reqKey[i] ^ PB_RESP_XOR_MASK;
	}
	return out;
}

const xorRotBytes = new Uint8Array(PB_KEY_LEN);
const xorRotWords = new Uint32Array(xorRotBytes.buffer);
const xorRotQwords =
	typeof BigUint64Array === 'function'
		? new BigUint64Array(xorRotBytes.buffer)
		: null;

export function xorMaskInPlace(
	data: Uint8Array,
	key: Uint8Array,
	startOffset = 0,
): void {
	const len = data.length;
	if (len < 32) {
		for (let i = 0; i < len; i++) {
			data[i] ^= key[(i + startOffset) & 15];
		}
		return;
	}

	let i = 0;
	if (xorRotQwords !== null) {
		const head = (8 - (data.byteOffset & 7)) & 7;
		while (i < head) {
			data[i] ^= key[(i + startOffset) & 15];
			i++;
		}

		const rot = (i + startOffset) & 15;
		for (let r = 0; r < 16; r++) {
			xorRotBytes[r] = key[(rot + r) & 15];
		}
		const k0 = xorRotQwords[0];
		const k1 = xorRotQwords[1];

		const wordCount = ((len - i) >>> 4) << 1;
		const words = new BigUint64Array(
			data.buffer,
			data.byteOffset + i,
			wordCount,
		);
		for (let j = 0; j < wordCount; j += 2) {
			words[j] ^= k0;
			words[j + 1] ^= k1;
		}
		i += wordCount * 8;

		for (; i < len; i++) {
			data[i] ^= key[(i + startOffset) & 15];
		}
		return;
	}

	const head = (4 - (data.byteOffset & 3)) & 3;
	while (i < head) {
		data[i] ^= key[(i + startOffset) & 15];
		i++;
	}

	const rot = (i + startOffset) & 15;
	for (let r = 0; r < 16; r++) {
		xorRotBytes[r] = key[(rot + r) & 15];
	}
	const k0 = xorRotWords[0];
	const k1 = xorRotWords[1];
	const k2 = xorRotWords[2];
	const k3 = xorRotWords[3];

	const wordCount = ((len - i) >>> 4) << 2;
	const words = new Uint32Array(data.buffer, data.byteOffset + i, wordCount);
	for (let j = 0; j < wordCount; j += 4) {
		words[j] ^= k0;
		words[j + 1] ^= k1;
		words[j + 2] ^= k2;
		words[j + 3] ^= k3;
	}
	i += wordCount * 4;

	for (; i < len; i++) {
		data[i] ^= key[(i + startOffset) & 15];
	}
}

function generateRandomKey(): Uint8Array {
	const key = new Uint8Array(PB_KEY_LEN);
	if (
		typeof globalThis.crypto !== 'undefined' &&
		typeof globalThis.crypto.getRandomValues === 'function'
	) {
		globalThis.crypto.getRandomValues(key);
	} else {
		for (let i = 0; i < PB_KEY_LEN; i++) {
			key[i] = (Math.random() * 256) | 0;
		}
	}
	return key;
}

function normalizeHeaders(
	headers?: ReadonlyArray<readonly [string, string]> | Record<string, string>,
): Array<[string, string]> {
	if (!headers) return [];
	if (Array.isArray(headers)) {
		const len = headers.length;
		const out = new Array<[string, string]>(len);
		for (let i = 0; i < len; i++) {
			const entry = headers[i];
			const k = entry[0];
			const v = entry[1];
			out[i] = [
				typeof k === 'string' ? k : String(k),
				typeof v === 'string' ? v : String(v),
			];
		}
		return out;
	}
	const rec = headers as Record<string, string>;
	const keys = Object.keys(rec);
	const len = keys.length;
	const out = new Array<[string, string]>(len);
	for (let i = 0; i < len; i++) {
		const k = keys[i];
		const v = rec[k];
		out[i] = [k, typeof v === 'string' ? v : String(v)];
	}
	return out;
}

/**
 * Encode a Page Bundle v1 request in little-endian wire format with 16-byte XOR masking.
 */
export function encodePageBundleRequest(
	req: PageBundleRequestInput,
): EncodedPageBundleRequest {
	const key = req.key ? new Uint8Array(req.key) : generateRandomKey();
	if (key.length !== PB_KEY_LEN) {
		throw new RangeError(`Expected ${PB_KEY_LEN}-byte key, got ${key.length}`);
	}

	const urlBytes = encodeAsciiOrUtf8(req.url);
	if (urlBytes.length === 0 || urlBytes.length > 8192) {
		throw new RangeError(`Invalid URL byte length: ${urlBytes.length}`);
	}

	const methodBytes = encodeAsciiOrUtf8(req.method ?? 'GET');
	if (methodBytes.length === 0 || methodBytes.length > 32) {
		throw new RangeError(`Invalid method byte length: ${methodBytes.length}`);
	}

	const headerPairs = normalizeHeaders(req.headers);
	if (headerPairs.length > 256) {
		throw new RangeError(`Too many headers: ${headerPairs.length}`);
	}
	const encodedHeaders: Array<[Uint8Array, Uint8Array]> = [];
	let headersByteLen = 0;
	for (const [k, v] of headerPairs) {
		const kb = encodeAsciiOrUtf8(k);
		const vb = encodeAsciiOrUtf8(v);
		if (kb.length > 0xffff || vb.length > 0xffff) {
			throw new RangeError('Header key/value exceeds u16 length');
		}
		headersByteLen += 4 + kb.length + vb.length;
		encodedHeaders.push([kb, vb]);
	}

	const cacheHashes = req.cacheHashes ?? [];
	if (cacheHashes.length > 4096) {
		throw new RangeError(`Too many cache hashes: ${cacheHashes.length}`);
	}

	const bodyBytes =
		req.body === undefined
			? EMPTY_BYTES
			: typeof req.body === 'string'
				? encodeAsciiOrUtf8(req.body)
				: req.body;

	const payloadLen =
		1 + // version
		1 + // flags
		2 +
		urlBytes.length +
		2 +
		methodBytes.length +
		2 +
		headersByteLen +
		2 +
		cacheHashes.length * 8 +
		4 +
		bodyBytes.length;

	const totalLen = PB_KEY_LEN + payloadLen;
	if (totalLen > PB_MAX_REQ_BYTES) {
		throw new RangeError(
			`Page bundle request ${totalLen} exceeds max ${PB_MAX_REQ_BYTES}`,
		);
	}

	const out = new Uint8Array(totalLen);
	out.set(key, 0);

	const payload = out.subarray(PB_KEY_LEN);
	const view = new DataView(
		payload.buffer,
		payload.byteOffset,
		payload.byteLength,
	);
	let pos = 0;

	view.setUint8(pos++, PB_WIRE_VERSION);
	view.setUint8(pos++, (req.flags ?? PB_DEFAULT_FLAGS) & 0xff);

	view.setUint16(pos, urlBytes.length, true);
	pos += 2;
	payload.set(urlBytes, pos);
	pos += urlBytes.length;

	view.setUint16(pos, methodBytes.length, true);
	pos += 2;
	payload.set(methodBytes, pos);
	pos += methodBytes.length;

	view.setUint16(pos, encodedHeaders.length, true);
	pos += 2;
	for (const [kb, vb] of encodedHeaders) {
		view.setUint16(pos, kb.length, true);
		pos += 2;
		payload.set(kb, pos);
		pos += kb.length;
		view.setUint16(pos, vb.length, true);
		pos += 2;
		payload.set(vb, pos);
		pos += vb.length;
	}

	view.setUint16(pos, cacheHashes.length, true);
	pos += 2;
	for (let i = 0; i < cacheHashes.length; i++) {
		view.setBigUint64(pos, cacheHashes[i] & U64_MASK, true);
		pos += 8;
	}

	view.setUint32(pos, bodyBytes.length, true);
	pos += 4;
	payload.set(bodyBytes, pos);

	xorMaskInPlace(payload, key);

	return {
		bytes: out,
		key,
		responseKey: deriveResponseKey(key),
	};
}

function writeU16LE(buf: Uint8Array, offset: number, value: number): void {
	buf[offset] = value & 0xff;
	buf[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32LE(buf: Uint8Array, offset: number, value: number): void {
	buf[offset] = value & 0xff;
	buf[offset + 1] = (value >>> 8) & 0xff;
	buf[offset + 2] = (value >>> 16) & 0xff;
	buf[offset + 3] = (value >>> 24) & 0xff;
}

function readU16LE(buf: Uint8Array, offset: number): number {
	return buf[offset] | (buf[offset + 1] << 8);
}

function readU32LE(buf: Uint8Array, offset: number): number {
	return (
		(buf[offset] |
			(buf[offset + 1] << 8) |
			(buf[offset + 2] << 16) |
			(buf[offset + 3] << 24)) >>>
		0
	);
}

export function encodeTrailerPayload(
	stats: PageBundleTrailerStats,
): Uint8Array {
	const buf = new Uint8Array(8);
	writeU16LE(buf, 0, stats.totalEntries);
	writeU32LE(buf, 2, stats.edgeElapsedMs);
	writeU16LE(buf, 6, stats.skippedCached);
	return buf;
}

export function decodeTrailerPayload(
	bytes: Uint8Array,
): PageBundleTrailerStats {
	if (bytes.byteLength < 8) {
		throw new RangeError('Truncated page bundle trailer payload');
	}
	return {
		totalEntries: readU16LE(bytes, 0),
		edgeElapsedMs: readU32LE(bytes, 2),
		skippedCached: readU16LE(bytes, 6),
	};
}

export function encodeDomSnapshotPayload(
	snapshot: DomSnapshotPayload,
): Uint8Array {
	return textEncoder.encode(JSON.stringify(snapshot));
}

export function decodeDomSnapshotPayload(
	bytes: Uint8Array,
): DomSnapshotPayload {
	const raw = JSON.parse(
		textDecoder.decode(bytes),
	) as Partial<DomSnapshotPayload>;
	const out: DomSnapshotPayload = {
		version: 1,
		html: typeof raw.html === 'string' ? raw.html : '',
		title: typeof raw.title === 'string' ? raw.title : '',
		finalUrl: typeof raw.finalUrl === 'string' ? raw.finalUrl : '',
		executedScripts: Array.isArray(raw.executedScripts)
			? toStringArray(raw.executedScripts)
			: [],
		inlineStyles: Array.isArray(raw.inlineStyles)
			? toStringArray(raw.inlineStyles)
			: [],
		ssrNodeCount: typeof raw.ssrNodeCount === 'number' ? raw.ssrNodeCount : 0,
	};
	if (typeof raw.themeColor === 'string' && raw.themeColor) {
		out.themeColor = raw.themeColor;
	}
	if (typeof raw.colorScheme === 'string' && raw.colorScheme) {
		out.colorScheme = raw.colorScheme;
	}
	return out;
}

function toStringArray(arr: readonly unknown[]): string[] {
	const n = arr.length;
	if (n === 0) return [];
	const out: string[] = new Array(n);
	for (let i = 0; i < n; i++) {
		const v = arr[i];
		out[i] = typeof v === 'string' ? v : String(v);
	}
	return out;
}

/**
 * Encode `ENTRY_MANIFEST` (`0x07`) payload as UTF-8 newline-separated URLs with `#hash` stripped.
 */
export function encodeManifestPayload(urls: ReadonlyArray<string>): Uint8Array {
	let out = '';
	for (const raw of urls) {
		const trimmed = raw.trim();
		const hashIdx = trimmed.indexOf('#');
		const norm = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
		if (norm) out = out ? `${out}\n${norm}` : norm;
	}
	return encodeAsciiOrUtf8(out);
}

/**
 * Decode `ENTRY_MANIFEST` (`0x07`) payload into normalized URLs with `#hash` stripped.
 */
export function decodeManifestPayload(bytes: Uint8Array): string[] {
	const text = textDecoder.decode(bytes);
	const len = text.length;
	if (len === 0) return [];
	const out: string[] = [];
	let pos = 0;
	while (pos <= len) {
		const nl = text.indexOf('\n', pos);
		const lineEnd = nl === -1 ? len : nl;
		let a = pos;
		let b = lineEnd;
		while (a < b) {
			const c = text.charCodeAt(a);
			if (c > 32 || (c !== 32 && c !== 9 && c !== 13 && c !== 11 && c !== 12))
				break;
			a++;
		}
		while (b > a) {
			const c = text.charCodeAt(b - 1);
			if (c > 32 || (c !== 32 && c !== 9 && c !== 13 && c !== 11 && c !== 12))
				break;
			b--;
		}
		if (a < b) {
			if (text.charCodeAt(a) >= 0x80 || text.charCodeAt(b - 1) >= 0x80) {
				const trimmed = text.slice(a, b).trim();
				if (trimmed) {
					const hashIdx = trimmed.indexOf('#');
					const norm = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
					if (norm) out.push(norm);
				}
			} else {
				const hashIdx = text.indexOf('#', a);
				const end = hashIdx !== -1 && hashIdx < b ? hashIdx : b;
				if (end > a) {
					out.push(text.slice(a, end));
				}
			}
		}
		if (nl === -1) break;
		pos = nl + 1;
	}
	return out;
}

export function encodeStateHydratePayload(
	state: StateHydratePayload,
): Uint8Array {
	return textEncoder.encode(JSON.stringify(state));
}

export function decodeStateHydratePayload(
	bytes: Uint8Array,
): StateHydratePayload {
	const raw = JSON.parse(
		textDecoder.decode(bytes),
	) as Partial<StateHydratePayload>;
	const rawStorage =
		raw.storage && typeof raw.storage === 'object' ? raw.storage : undefined;
	const hasOwn = Object.prototype.hasOwnProperty;
	const localStorage: Record<string, string> = {};
	if (rawStorage?.localStorage && typeof rawStorage.localStorage === 'object') {
		const src = rawStorage.localStorage;
		for (const k in src) {
			if (hasOwn.call(src, k)) {
				const v = src[k];
				localStorage[k] = typeof v === 'string' ? v : String(v);
			}
		}
	}
	const sessionStorage: Record<string, string> = {};
	if (
		rawStorage?.sessionStorage &&
		typeof rawStorage.sessionStorage === 'object'
	) {
		const src = rawStorage.sessionStorage;
		for (const k in src) {
			if (hasOwn.call(src, k)) {
				const v = src[k];
				sessionStorage[k] = typeof v === 'string' ? v : String(v);
			}
		}
	}
	const rawStats =
		raw.stats && typeof raw.stats === 'object' ? raw.stats : undefined;
	const stats: NonNullable<StateHydratePayload['stats']> = {
		ssrMs: typeof rawStats?.ssrMs === 'number' ? rawStats.ssrMs : 0,
		scriptsExecuted:
			typeof rawStats?.scriptsExecuted === 'number'
				? rawStats.scriptsExecuted
				: 0,
		domMutations:
			typeof rawStats?.domMutations === 'number' ? rawStats.domMutations : 0,
	};
	if (rawStats?.abortedByBudget) stats.abortedByBudget = true;
	const out: StateHydratePayload = {
		version: 1,
		executedScripts: Array.isArray(raw.executedScripts)
			? toStringArray(raw.executedScripts)
			: [],
		globals:
			raw.globals &&
			typeof raw.globals === 'object' &&
			!Array.isArray(raw.globals)
				? (raw.globals as Record<string, unknown>)
				: {},
		storage: { localStorage, sessionStorage },
		cookies: Array.isArray(raw.cookies) ? toStringArray(raw.cookies) : [],
		pendingTimers: Array.isArray(raw.pendingTimers)
			? (raw.pendingTimers as SerializedPendingTimer[])
			: [],
		stats,
	};
	if (raw.heap && typeof raw.heap === 'object') out.heap = raw.heap;
	return out;
}

/**
 * Binary encoder for `PB_ENTRY_TYPE.WASM_HEAP` (`11`) linear-memory heap
 * snapshots. Little-endian layout with zero base64 overhead on WASM/heap bytes.
 */
export function encodeWasmHeapPayload(
	payload: WasmHeapWirePayload,
): Uint8Array {
	const encodedListeners: Array<{
		nodeId: number;
		closurePtr: number;
		typeBytes: Uint8Array;
	}> = [];
	let listenersByteLen = 0;
	for (const l of payload.listeners) {
		const rawType = encodeAsciiOrUtf8(l.eventType);
		const typeBytes =
			rawType.byteLength > 0xffff ? rawType.subarray(0, 0xffff) : rawType;
		listenersByteLen += 4 + 4 + 2 + typeBytes.byteLength;
		encodedListeners.push({
			nodeId: l.nodeId >>> 0,
			closurePtr: l.closurePtr >>> 0,
			typeBytes,
		});
	}
	const debugBytes =
		payload.debugInfo !== undefined
			? textEncoder.encode(JSON.stringify(payload.debugInfo))
			: EMPTY_BYTES;

	const totalLen =
		1 + // version
		8 + // wasmHash
		4 + // heapTop
		4 +
		payload.wasmBinary.byteLength +
		4 +
		payload.heapBytes.byteLength +
		2 +
		listenersByteLen +
		4 +
		debugBytes.byteLength;

	const out = new Uint8Array(totalLen);
	const view = new DataView(out.buffer);
	let pos = 0;

	view.setUint8(pos++, 1);
	view.setBigUint64(pos, payload.wasmHash & U64_MASK, true);
	pos += 8;
	view.setUint32(pos, payload.heapTop >>> 0, true);
	pos += 4;

	view.setUint32(pos, payload.wasmBinary.byteLength >>> 0, true);
	pos += 4;
	out.set(payload.wasmBinary, pos);
	pos += payload.wasmBinary.byteLength;

	view.setUint32(pos, payload.heapBytes.byteLength >>> 0, true);
	pos += 4;
	out.set(payload.heapBytes, pos);
	pos += payload.heapBytes.byteLength;

	view.setUint16(pos, encodedListeners.length & 0xffff, true);
	pos += 2;
	for (const l of encodedListeners) {
		view.setUint32(pos, l.nodeId, true);
		pos += 4;
		view.setUint32(pos, l.closurePtr, true);
		pos += 4;
		view.setUint16(pos, l.typeBytes.byteLength, true);
		pos += 2;
		out.set(l.typeBytes, pos);
		pos += l.typeBytes.byteLength;
	}

	view.setUint32(pos, debugBytes.byteLength >>> 0, true);
	pos += 4;
	if (debugBytes.byteLength > 0) {
		out.set(debugBytes, pos);
	}

	return out;
}

/**
 * Binary decoder for `PB_ENTRY_TYPE.WASM_HEAP` (`11`) linear-memory heap
 * snapshots.
 */
export function decodeWasmHeapPayload(bytes: Uint8Array): WasmHeapWirePayload {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let pos = 0;
	const ensure = (n: number): void => {
		if (pos + n > bytes.byteLength) {
			throw new RangeError('Truncated WASM heap payload');
		}
	};

	ensure(1 + 8 + 4 + 4);
	const version = view.getUint8(pos++);
	if (version !== 1) {
		throw new RangeError(`Unsupported WASM heap payload version ${version}`);
	}
	const wasmHash = view.getBigUint64(pos, true);
	pos += 8;
	const heapTop = view.getUint32(pos, true);
	pos += 4;

	const wasmLen = view.getUint32(pos, true);
	pos += 4;
	ensure(wasmLen + 4);
	const wasmBinary = bytes.slice(pos, pos + wasmLen);
	pos += wasmLen;

	const heapLen = view.getUint32(pos, true);
	pos += 4;
	ensure(heapLen + 2);
	const heapBytes = bytes.slice(pos, pos + heapLen);
	pos += heapLen;

	const listenerCount = view.getUint16(pos, true);
	pos += 2;
	const listeners: WasmHeapWireListener[] = [];
	for (let i = 0; i < listenerCount; i++) {
		ensure(4 + 4 + 2);
		const nodeId = view.getUint32(pos, true);
		pos += 4;
		const closurePtr = view.getUint32(pos, true);
		pos += 4;
		const typeLen = view.getUint16(pos, true);
		pos += 2;
		ensure(typeLen);
		const eventType = textDecoder.decode(bytes.subarray(pos, pos + typeLen));
		pos += typeLen;
		listeners.push({ nodeId, eventType, closurePtr });
	}

	let debugInfo: unknown;
	if (pos + 4 <= bytes.byteLength) {
		const debugLen = view.getUint32(pos, true);
		pos += 4;
		if (debugLen > 0) {
			ensure(debugLen);
			debugInfo = JSON.parse(
				textDecoder.decode(bytes.subarray(pos, pos + debugLen)),
			);
		}
	}

	const out: WasmHeapWirePayload = {
		version: 1,
		wasmBinary,
		wasmHash,
		heapTop,
		heapBytes,
		listeners,
	};
	if (debugInfo !== undefined) out.debugInfo = debugInfo;
	return out;
}

/**
 * Decode a Page Bundle v1 request from raw masked wire bytes.
 * Bit-exact with Rust `stomp_edge::wire::decode_request`.
 */
export function decodePageBundleRequest(
	buf: Uint8Array,
): DecodedPageBundleRequest {
	if (buf.byteLength > PB_MAX_REQ_BYTES) {
		throw new RangeError(
			`Page bundle request ${buf.byteLength} exceeds max ${PB_MAX_REQ_BYTES}`,
		);
	}
	if (buf.byteLength < PB_KEY_LEN + 2) {
		throw new RangeError('Truncated page bundle request');
	}
	const key = buf.subarray(0, PB_KEY_LEN);
	const payload = buf.slice(PB_KEY_LEN);
	xorMaskInPlace(payload, key);

	const view = new DataView(
		payload.buffer,
		payload.byteOffset,
		payload.byteLength,
	);
	let pos = 0;
	const ensure = (n: number): void => {
		if (pos + n > payload.byteLength) {
			throw new RangeError('Truncated page bundle request');
		}
	};

	ensure(2);
	const version = view.getUint8(pos++);
	if (version !== PB_WIRE_VERSION) {
		throw new RangeError(`Unsupported wire version ${version}`);
	}
	const flags = view.getUint8(pos++);

	ensure(2);
	const urlLen = view.getUint16(pos, true);
	pos += 2;
	if (urlLen === 0 || urlLen > 8192) {
		throw new RangeError(`Invalid URL byte length: ${urlLen}`);
	}
	ensure(urlLen + 2);
	const url = textDecoder.decode(payload.subarray(pos, pos + urlLen));
	pos += urlLen;

	const methodLen = view.getUint16(pos, true);
	pos += 2;
	if (methodLen === 0 || methodLen > 32) {
		throw new RangeError(`Invalid method byte length: ${methodLen}`);
	}
	ensure(methodLen + 2);
	const method = textDecoder.decode(payload.subarray(pos, pos + methodLen));
	pos += methodLen;

	const headersCount = view.getUint16(pos, true);
	pos += 2;
	if (headersCount > 256) {
		throw new RangeError(`Too many headers: ${headersCount}`);
	}
	const headers: Array<[string, string]> = [];
	for (let i = 0; i < headersCount; i++) {
		ensure(2);
		const kLen = view.getUint16(pos, true);
		pos += 2;
		ensure(kLen + 2);
		const k = textDecoder.decode(payload.subarray(pos, pos + kLen));
		pos += kLen;
		const vLen = view.getUint16(pos, true);
		pos += 2;
		ensure(vLen);
		const v = textDecoder.decode(payload.subarray(pos, pos + vLen));
		pos += vLen;
		headers.push([k, v]);
	}

	ensure(2);
	const cacheHashCount = view.getUint16(pos, true);
	pos += 2;
	if (cacheHashCount > 4096) {
		throw new RangeError(`Too many cache hashes: ${cacheHashCount}`);
	}
	ensure(cacheHashCount * 8 + 4);
	const cacheHashes = new Array<bigint>(cacheHashCount);
	for (let i = 0; i < cacheHashCount; i++) {
		cacheHashes[i] = view.getBigUint64(pos, true);
		pos += 8;
	}

	const bodyLen = view.getUint32(pos, true);
	pos += 4;
	if (bodyLen > PB_MAX_REQ_BYTES) {
		throw new RangeError(`Page bundle request body exceeds max size`);
	}
	ensure(bodyLen);
	const body = payload.subarray(pos, pos + bodyLen);

	return {
		key,
		responseKey: deriveResponseKey(key),
		version,
		flags,
		url,
		method,
		headers,
		cacheHashes,
		body,
	};
}

/**
 * Encode one response frame as `u32 frame_len (LE) + masked_frame`.
 * Bit-exact with Rust `stomp_edge::wire::encode_response_frame`.
 */
export function encodePageBundleFrame(
	entry: {
		entryType: PageBundleEntryType | number;
		encoding?: number;
		status?: number;
		urlHash?: bigint;
		finalUrl?: string;
		contentType?: string;
		headers?: ReadonlyArray<readonly [string, string]>;
		payload?: Uint8Array;
	},
	responseKey: Uint8Array,
): Uint8Array {
	if (responseKey.length !== PB_KEY_LEN) {
		throw new RangeError(
			`Expected ${PB_KEY_LEN}-byte response key, got ${responseKey.length}`,
		);
	}
	const urlBytes = encodeAsciiOrUtf8(entry.finalUrl ?? '');
	const urlLen = Math.min(urlBytes.length, 0xffff);
	const ctBytes = encodeAsciiOrUtf8(entry.contentType ?? '');
	const ctLen = Math.min(ctBytes.length, 0xffff);
	const hdrs = entry.headers ?? [];
	const hdrCnt = Math.min(hdrs.length, 0xffff);
	const encodedHdrs: Array<[Uint8Array, Uint8Array]> = [];
	let hdrBytesLen = 0;
	for (let i = 0; i < hdrCnt; i++) {
		const kb = encodeAsciiOrUtf8(hdrs[i][0]).subarray(0, 0xffff);
		const vb = encodeAsciiOrUtf8(hdrs[i][1]).subarray(0, 0xffff);
		hdrBytesLen += 4 + kb.length + vb.length;
		encodedHdrs.push([kb, vb]);
	}
	const payload = entry.payload ?? EMPTY_BYTES;
	const rawLen =
		1 +
		1 +
		2 +
		8 +
		2 +
		urlLen +
		2 +
		ctLen +
		2 +
		hdrBytesLen +
		4 +
		payload.byteLength;
	const out = new Uint8Array(4 + rawLen);
	writeU32LE(out, 0, rawLen);
	const raw = out.subarray(4);
	const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
	let pos = 0;

	view.setUint8(pos++, entry.entryType & 0xff);
	view.setUint8(pos++, (entry.encoding ?? PB_ENCODING_RAW) & 0xff);
	view.setUint16(pos, (entry.status ?? 200) & 0xffff, true);
	pos += 2;
	view.setBigUint64(pos, (entry.urlHash ?? 0n) & U64_MASK, true);
	pos += 8;

	view.setUint16(pos, urlLen, true);
	pos += 2;
	raw.set(urlBytes.subarray(0, urlLen), pos);
	pos += urlLen;

	view.setUint16(pos, ctLen, true);
	pos += 2;
	raw.set(ctBytes.subarray(0, ctLen), pos);
	pos += ctLen;

	view.setUint16(pos, encodedHdrs.length, true);
	pos += 2;
	for (const [kb, vb] of encodedHdrs) {
		view.setUint16(pos, kb.length, true);
		pos += 2;
		raw.set(kb, pos);
		pos += kb.length;
		view.setUint16(pos, vb.length, true);
		pos += 2;
		raw.set(vb, pos);
		pos += vb.length;
	}

	view.setUint32(pos, payload.byteLength >>> 0, true);
	pos += 4;
	raw.set(payload, pos);

	xorMaskInPlace(raw, responseKey);
	return out;
}

/**
 * Decode one masked response frame body (without the 4-byte length prefix).
 */
export function decodePageBundleFrame(
	maskedFrame: Uint8Array,
	responseKey: Uint8Array,
): PageBundleEntry {
	const raw = new Uint8Array(maskedFrame.byteLength);
	raw.set(maskedFrame);
	xorMaskInPlace(raw, responseKey);

	const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
	let pos = 0;

	const ensure = (n: number): void => {
		if (pos + n > raw.byteLength) {
			throw new RangeError('Truncated page bundle response frame');
		}
	};

	ensure(1 + 1 + 2 + 8 + 2);
	const entryType = view.getUint8(pos++);
	const encoding = view.getUint8(pos++);
	const status = view.getUint16(pos, true);
	pos += 2;
	const urlHash = view.getBigUint64(pos, true);
	pos += 8;

	const urlLen = view.getUint16(pos, true);
	pos += 2;
	ensure(urlLen + 2);
	const finalUrl = textDecoder.decode(raw.subarray(pos, pos + urlLen));
	pos += urlLen;

	const ctLen = view.getUint16(pos, true);
	pos += 2;
	ensure(ctLen + 2);
	const contentType = textDecoder.decode(raw.subarray(pos, pos + ctLen));
	pos += ctLen;

	const headersCount = view.getUint16(pos, true);
	pos += 2;
	ensure(headersCount * 4);
	const headers = new Array<[string, string]>(headersCount);
	for (let i = 0; i < headersCount; i++) {
		ensure(2);
		const kLen = view.getUint16(pos, true);
		pos += 2;
		ensure(kLen + 2);
		const k = textDecoder.decode(raw.subarray(pos, pos + kLen));
		pos += kLen;
		const vLen = view.getUint16(pos, true);
		pos += 2;
		ensure(vLen);
		const v = textDecoder.decode(raw.subarray(pos, pos + vLen));
		pos += vLen;
		headers[i] = [k, v];
	}

	ensure(4);
	const payloadLen = view.getUint32(pos, true);
	pos += 4;
	ensure(payloadLen);
	const payload = raw.subarray(pos, pos + payloadLen);

	const entry: PageBundleEntry = {
		entryType,
		encoding,
		status,
		urlHash,
		finalUrl,
		contentType,
		headers,
		payload,
	};

	if (entryType === PB_ENTRY_TYPE.TRAILER) {
		entry.trailer = decodeTrailerPayload(payload);
	}

	return entry;
}

interface BrotliDecExports {
	memory: WebAssembly.Memory;
	alloc: (len: number) => number;
	dealloc: (ptr: number, len: number) => void;
	decompress: (inPtr: number, inLen: number, maxOut: number) => number;
	out_ptr: () => number;
	out_len: () => number;
	reset_out: () => void;
}

const MAX_RETAINED_WASM_MEMORY_BYTES = 32 * 1024 * 1024;
const BROTLI_WASM_FILENAME = 'brotliDec.wasm';

const CURRENT_SCRIPT_URL = (() => {
	try {
		const doc = (
			globalThis as unknown as {
				document?: { currentScript?: { src?: string } | null };
			}
		).document;
		return typeof doc?.currentScript?.src === 'string'
			? doc.currentScript.src
			: '';
	} catch {
		return '';
	}
})();

interface SharedBrotliWasmState {
	module: WebAssembly.Module | null;
	exports: BrotliDecExports | null;
	promise: Promise<boolean> | null;
}

const BROTLI_WASM_SHARED_KEY = Symbol.for('stomp.brotliDecWasm');

function getSharedBrotliWasmState(): SharedBrotliWasmState {
	const g = globalThis as Record<PropertyKey, unknown>;
	const existing = g[BROTLI_WASM_SHARED_KEY] as
		SharedBrotliWasmState | undefined;
	if (existing && typeof existing === 'object') {
		return existing;
	}
	const created: SharedBrotliWasmState = {
		module: null,
		exports: null,
		promise: null,
	};
	g[BROTLI_WASM_SHARED_KEY] = created;
	return created;
}

let explicitWasmUrl: string | undefined;
let nodeWasmLoadAttempted = false;

export function setBrotliDecWasmUrl(url: string | undefined): void {
	explicitWasmUrl = url;
}

export function resetBrotliDecWasmForTest(): void {
	const shared = getSharedBrotliWasmState();
	shared.module = null;
	shared.exports = null;
	shared.promise = null;
	nodeWasmLoadAttempted = false;
	explicitWasmUrl = undefined;
}

export function isBrotliDecWasmAvailable(): boolean {
	if (getSharedBrotliWasmState().exports !== null) return true;
	return (
		typeof WebAssembly === 'object' &&
		typeof WebAssembly.compile === 'function' &&
		typeof WebAssembly.instantiate === 'function'
	);
}

export function isBrotliDecWasmReady(): boolean {
	return getSharedBrotliWasmState().exports !== null;
}

function resolveBrotliDecWasmUrls(overrideUrl?: string): string[] {
	const direct = overrideUrl ?? explicitWasmUrl;
	if (direct) return [direct];
	const out: string[] = [];
	const add = (candidate: string) => {
		if (candidate && !out.includes(candidate)) out.push(candidate);
	};
	const addRelativeTo = (base: string) => {
		if (
			!base ||
			(!base.startsWith('https://') && !base.startsWith('http://'))
		) {
			return;
		}
		try {
			add(new URL(BROTLI_WASM_FILENAME, base).href);
		} catch {
			// Ignore malformed base URL.
		}
	};
	try {
		const metaUrl = import.meta.url;
		if (typeof metaUrl === 'string') addRelativeTo(metaUrl);
	} catch {
		// Ignore environments without import.meta.url.
	}
	if (CURRENT_SCRIPT_URL) {
		addRelativeTo(CURRENT_SCRIPT_URL);
	}
	const g = globalThis as unknown as {
		document?: unknown;
		location?: { href?: string };
	};
	if (
		typeof g.document === 'undefined' &&
		typeof g.location?.href === 'string'
	) {
		addRelativeTo(g.location.href);
	}
	add(`/runtime/${BROTLI_WASM_FILENAME}`);
	add(`/stomp/${BROTLI_WASM_FILENAME}`);
	return out;
}

function loadBrotliWasmBytesNode(): Uint8Array | null {
	const proc = (
		globalThis as unknown as {
			process?: {
				getBuiltinModule?: (id: string) => unknown;
				cwd?: () => string;
			};
		}
	).process;
	if (!proc || typeof proc.getBuiltinModule !== 'function') {
		return null;
	}
	const fs = proc.getBuiltinModule('node:fs') as
		| {
				existsSync?: (p: string) => boolean;
				readFileSync?: (p: string) => Uint8Array;
		  }
		| undefined;
	const pathMod = proc.getBuiltinModule('node:path') as
		| {
				resolve?: (...paths: string[]) => string;
				dirname?: (p: string) => string;
		  }
		| undefined;
	const urlMod = proc.getBuiltinModule('node:url') as
		| {
				fileURLToPath?: (u: string) => string;
		  }
		| undefined;
	if (!fs?.existsSync || !fs?.readFileSync || !pathMod?.resolve) {
		return null;
	}

	const candidates: string[] = [];
	try {
		const metaUrl = import.meta.url;
		if (metaUrl && metaUrl.startsWith('file:') && urlMod?.fileURLToPath) {
			const here = pathMod.dirname?.(urlMod.fileURLToPath(metaUrl));
			if (here) {
				candidates.push(
					pathMod.resolve(here, BROTLI_WASM_FILENAME),
					pathMod.resolve(here, `wasm/${BROTLI_WASM_FILENAME}`),
					pathMod.resolve(here, `../wasm/${BROTLI_WASM_FILENAME}`),
					pathMod.resolve(here, `../dist/${BROTLI_WASM_FILENAME}`),
					pathMod.resolve(here, `../../dist/${BROTLI_WASM_FILENAME}`),
				);
			}
		}
	} catch {
		// Ignore environments without file: import.meta.url.
	}

	if (typeof proc.cwd === 'function') {
		const cwd = proc.cwd();
		candidates.push(
			pathMod.resolve(cwd, `dist/${BROTLI_WASM_FILENAME}`),
			pathMod.resolve(cwd, `src/wasm/${BROTLI_WASM_FILENAME}`),
		);
	}

	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			const raw = fs.readFileSync(candidate);
			return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
		}
	}
	return null;
}

function tryLoadBrotliWasmNodeSync(): BrotliDecExports | null {
	const shared = getSharedBrotliWasmState();
	if (shared.exports) return shared.exports;
	if (nodeWasmLoadAttempted) return null;
	nodeWasmLoadAttempted = true;
	const bytes = loadBrotliWasmBytesNode();
	if (!bytes) return null;
	try {
		initBrotliDecWasm(bytes);
		return shared.exports;
	} catch {
		return null;
	}
}

export function initBrotliDecWasm(
	input?: Uint8Array | ArrayBuffer | WebAssembly.Module,
): boolean {
	if (!input) {
		return tryLoadBrotliWasmNodeSync() !== null;
	}
	const shared = getSharedBrotliWasmState();
	const mod =
		input instanceof WebAssembly.Module
			? input
			: new WebAssembly.Module(
					input instanceof Uint8Array
						? (input.buffer.slice(
								input.byteOffset,
								input.byteOffset + input.byteLength,
							) as ArrayBuffer)
						: input,
				);
	shared.module = mod;
	const inst = new WebAssembly.Instance(mod, {});
	shared.exports = inst.exports as unknown as BrotliDecExports;
	return true;
}

export function initBrotliDecWasmAsync(url?: string): Promise<boolean> {
	const shared = getSharedBrotliWasmState();
	if (shared.exports) return Promise.resolve(true);
	if (tryLoadBrotliWasmNodeSync()) return Promise.resolve(true);
	if (shared.promise) return shared.promise;

	let initPromise: Promise<boolean> | null = null;
	initPromise = (async () => {
		const fetchFn = (
			globalThis as unknown as {
				fetch?: (input: string) => Promise<{
					ok: boolean;
					arrayBuffer: () => Promise<ArrayBuffer>;
				}>;
			}
		).fetch;
		if (typeof fetchFn !== 'function') return false;

		const urls = resolveBrotliDecWasmUrls(url);
		for (const candidate of urls) {
			try {
				const resp = await fetchFn(candidate);
				if (!resp.ok) continue;
				const buf = await resp.arrayBuffer();
				const bytes = new Uint8Array(buf);
				if (
					bytes.byteLength <= 8 ||
					bytes[0] !== 0x00 ||
					bytes[1] !== 0x61 ||
					bytes[2] !== 0x73 ||
					bytes[3] !== 0x6d
				) {
					continue;
				}
				const mod = await WebAssembly.compile(buf);
				shared.module = mod;
				const instance = await WebAssembly.instantiate(mod, {});
				shared.exports = instance.exports as unknown as BrotliDecExports;
				return true;
			} catch {
				// Try next candidate URL.
			}
		}
		if (shared.promise === initPromise) {
			shared.promise = null;
		}
		return false;
	})();

	shared.promise = initPromise;
	return initPromise;
}

/**
 * Lazy-loaded WASM Brotli decoder fallback for realms lacking native
 * `DecompressionStream('brotli')` (e.g. Chromium).
 */
export async function decompressBrotliWasm(
	compressed: Uint8Array,
	maxBytes = PB_MAX_DECODED_ENTRY_BYTES,
): Promise<Uint8Array> {
	const shared = getSharedBrotliWasmState();
	let exp = shared.exports;
	if (!exp && shared.module) {
		try {
			const fresh = new WebAssembly.Instance(shared.module, {});
			shared.exports = fresh.exports as unknown as BrotliDecExports;
			exp = shared.exports;
		} catch {
			shared.module = null;
		}
	}
	if (!exp) {
		exp = tryLoadBrotliWasmNodeSync();
	}
	if (!exp) {
		const ok = await initBrotliDecWasmAsync();
		exp = ok ? shared.exports : null;
	}
	if (!exp) {
		throw new Error('Brotli WASM decoder unavailable');
	}

	const inLen = compressed.byteLength >>> 0;
	let inPtr = 0;
	if (inLen > 0) {
		inPtr = exp.alloc(inLen) >>> 0;
		if (inPtr === 0) {
			throw new RangeError('Brotli WASM input allocation failed');
		}
		new Uint8Array(exp.memory.buffer, inPtr, inLen).set(compressed);
	}

	let rc: number;
	let trapped = false;
	try {
		rc = exp.decompress(inPtr, inLen, maxBytes >>> 0) | 0;
	} catch (error) {
		trapped = true;
		// A WASM trap leaves linear memory and allocator state unusable; drop the
		// instance so the next call re-instantiates cleanly from shared.module.
		if (shared.exports === exp) {
			shared.exports = null;
			shared.promise = null;
		}
		throw error;
	} finally {
		if (inPtr !== 0 && !trapped) {
			try {
				exp.dealloc(inPtr, inLen);
			} catch {
				if (shared.exports === exp) {
					shared.exports = null;
					shared.promise = null;
				}
			}
		}
	}

	if (rc === -2) {
		exp.reset_out();
		throw new RangeError(`Page bundle entry inflates past ${maxBytes} bytes`);
	}
	if (rc !== 0) {
		exp.reset_out();
		throw new Error(`Invalid brotli stream (code ${rc})`);
	}

	const outLen = exp.out_len() >>> 0;
	const outPtr = exp.out_ptr() >>> 0;
	const payload = new Uint8Array(outLen);
	if (outLen > 0) {
		payload.set(new Uint8Array(exp.memory.buffer, outPtr, outLen));
	}
	exp.reset_out();

	if (
		exp.memory.buffer.byteLength > MAX_RETAINED_WASM_MEMORY_BYTES &&
		shared.module
	) {
		try {
			const fresh = new WebAssembly.Instance(shared.module, {});
			shared.exports = fresh.exports as unknown as BrotliDecExports;
		} catch {
			// Keep existing instance if re-instantiation fails.
		}
	}

	return payload;
}

export type BrotliDecoderPreference = 'auto' | 'native' | 'wasm' | 'none';

let nativeBrotliSupported: boolean | undefined;
let gzipSupported: boolean | undefined;
let brotliDecoderPreference: BrotliDecoderPreference = 'auto';

export function setBrotliDecoderPreferenceForTest(
	pref: BrotliDecoderPreference,
): void {
	brotliDecoderPreference = pref;
}

function probeDecompressionStream(format: string): boolean {
	try {
		new DecompressionStream(format as CompressionFormat);
		return true;
	} catch {
		return false;
	}
}

/** Whether native `DecompressionStream('brotli')` works in this realm. */
export function pbNativeBrotliSupported(): boolean {
	if (nativeBrotliSupported !== undefined) return nativeBrotliSupported;
	nativeBrotliSupported = probeDecompressionStream('brotli');
	return nativeBrotliSupported;
}

/** Whether native `DecompressionStream('gzip')` works in this realm. */
export function pbGzipSupported(): boolean {
	if (gzipSupported !== undefined) return gzipSupported;
	gzipSupported = probeDecompressionStream('gzip');
	return gzipSupported;
}

/** Whether this realm can decode `PB_ENCODING_BROTLI` entries (native or lazy WASM). */
export function pbBrotliSupported(): boolean {
	if (brotliDecoderPreference === 'none') return false;
	if (brotliDecoderPreference === 'native') return pbNativeBrotliSupported();
	if (brotliDecoderPreference === 'wasm') return isBrotliDecWasmAvailable();
	return pbNativeBrotliSupported() || isBrotliDecWasmAvailable();
}

/**
 * Set `PB_FLAG.BROTLI` and `PB_FLAG.GZIP` on request flags when enabled and
 * immediately decodable in the current realm (native or already-ready WASM),
 * falling back to zero-latency native `GZIP` until Brotli WASM is ready.
 */
export function applyCompressionFlags(
	baseFlags: number,
	wantBrotli: boolean,
	wantGzip: boolean,
): number {
	let flags = baseFlags;
	const askBrotli = wantBrotli || (flags & PB_FLAG.BROTLI) !== 0;
	const askGzip = wantGzip || (flags & PB_FLAG.GZIP) !== 0;
	const brotliReadyNow =
		brotliDecoderPreference === 'none'
			? false
			: brotliDecoderPreference === 'native'
				? pbNativeBrotliSupported()
				: brotliDecoderPreference === 'wasm'
					? isBrotliDecWasmReady()
					: pbNativeBrotliSupported() || isBrotliDecWasmReady();
	if (
		askBrotli &&
		!brotliReadyNow &&
		brotliDecoderPreference !== 'none' &&
		brotliDecoderPreference !== 'native' &&
		typeof globalThis.fetch === 'function'
	) {
		void initBrotliDecWasmAsync().catch(() => {});
	}
	flags =
		askBrotli && brotliReadyNow
			? flags | PB_FLAG.BROTLI
			: flags & ~PB_FLAG.BROTLI;
	flags =
		askGzip && pbGzipSupported() ? flags | PB_FLAG.GZIP : flags & ~PB_FLAG.GZIP;
	return flags;
}

async function inflateWithDecompressionStream(
	format: string,
	compressed: Uint8Array,
	maxBytes: number,
): Promise<Uint8Array> {
	const ds = new DecompressionStream(format as CompressionFormat);
	const writer = ds.writable.getWriter();
	// Not awaited: a write waits for the reader below, which starts after it.
	const written = writer
		.write(compressed as unknown as BufferSource)
		.then(() => writer.close());
	written.catch(() => {});
	const reader = ds.readable.getReader();
	const parts: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				throw new RangeError(
					`Page bundle entry inflates past ${maxBytes} bytes`,
				);
			}
			parts.push(value);
		}
		await written;
	} catch (err) {
		await reader.cancel().catch(() => {});
		throw err;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// already released
		}
	}
	const payload = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		payload.set(part, at);
		at += part.byteLength;
	}
	return payload;
}

/**
 * Inflate a Gzip or Brotli entry back to a raw one. Raw entries pass through,
 * unknown encodings throw, and an entry expanding past `maxBytes` aborts.
 */
export async function inflatePageBundleEntry(
	entry: PageBundleEntry,
	maxBytes = PB_MAX_DECODED_ENTRY_BYTES,
): Promise<PageBundleEntry> {
	if (entry.encoding === PB_ENCODING_RAW) return entry;
	if (entry.encoding === PB_ENCODING_GZIP) {
		if (!pbGzipSupported()) {
			throw new Error(
				'Gzip page bundle entry but DecompressionStream is unavailable',
			);
		}
		const payload = await inflateWithDecompressionStream(
			'gzip',
			entry.payload,
			maxBytes,
		);
		return { ...entry, encoding: PB_ENCODING_RAW, payload };
	}
	if (entry.encoding === PB_ENCODING_BROTLI) {
		if (brotliDecoderPreference === 'none') {
			throw new Error('Brotli page bundle entry decoder disabled');
		}
		const useNative =
			brotliDecoderPreference !== 'wasm' && pbNativeBrotliSupported();
		const payload = useNative
			? await inflateWithDecompressionStream('brotli', entry.payload, maxBytes)
			: await decompressBrotliWasm(entry.payload, maxBytes);
		return { ...entry, encoding: PB_ENCODING_RAW, payload };
	}
	throw new RangeError(
		`Unsupported page bundle entry encoding ${entry.encoding}`,
	);
}

/**
 * Incremental streaming decoder for concatenated `u32 frame_len + masked_frame` chunks.
 * Uses a chunk queue instead of repeated buffer concatenation to stay O(N).
 */
export class PageBundleStreamDecoder {
	private readonly responseKey: Uint8Array;
	private chunks: Uint8Array[] = [];
	private headIndex = 0;
	private headOffset = 0;
	private bufferedBytes = 0;

	constructor(responseKey: Uint8Array) {
		if (responseKey.length !== PB_KEY_LEN) {
			throw new RangeError(
				`Expected ${PB_KEY_LEN}-byte response key, got ${responseKey.length}`,
			);
		}
		this.responseKey = new Uint8Array(responseKey);
	}

	private compactChunks(): void {
		if (this.headIndex >= this.chunks.length) {
			this.chunks.length = 0;
			this.headIndex = 0;
		} else if (
			this.headIndex >= 64 &&
			this.headIndex * 2 >= this.chunks.length
		) {
			this.chunks.splice(0, this.headIndex);
			this.headIndex = 0;
		}
	}

	private peekU32LE(): number {
		const headIdx = this.headIndex;
		const head = this.chunks[headIdx];
		const start = this.headOffset;
		if (head.byteLength - start >= 4) {
			return (
				(head[start] |
					(head[start + 1] << 8) |
					(head[start + 2] << 16) |
					(head[start + 3] << 24)) >>>
				0
			);
		}
		let val = 0;
		let shift = 0;
		for (let i = headIdx; i < this.chunks.length && shift < 32; i++) {
			const c = this.chunks[i];
			const off = i === headIdx ? start : 0;
			for (let j = off; j < c.byteLength && shift < 32; j++) {
				val |= c[j] << shift;
				shift += 8;
			}
		}
		return val >>> 0;
	}

	private skip(count: number): void {
		let rem = count;
		this.bufferedBytes -= count;
		while (rem > 0 && this.headIndex < this.chunks.length) {
			const head = this.chunks[this.headIndex];
			const avail = head.byteLength - this.headOffset;
			if (rem < avail) {
				this.headOffset += rem;
				return;
			}
			rem -= avail;
			this.headIndex++;
			this.headOffset = 0;
		}
		this.compactChunks();
	}

	private readSlice(count: number): Uint8Array {
		if (count === 0) return EMPTY_BYTES;
		const head = this.chunks[this.headIndex];
		const headAvail = head.byteLength - this.headOffset;
		if (headAvail >= count) {
			const slice = head.subarray(this.headOffset, this.headOffset + count);
			this.skip(count);
			return slice;
		}
		const out = new Uint8Array(count);
		let outPos = 0;
		let rem = count;
		while (rem > 0 && this.headIndex < this.chunks.length) {
			const c = this.chunks[this.headIndex];
			const start = this.headOffset;
			const take = Math.min(rem, c.byteLength - start);
			out.set(c.subarray(start, start + take), outPos);
			outPos += take;
			rem -= take;
			if (start + take >= c.byteLength) {
				this.headIndex++;
				this.headOffset = 0;
			} else {
				this.headOffset = start + take;
			}
		}
		this.bufferedBytes -= count;
		this.compactChunks();
		return out;
	}

	push(chunk: Uint8Array): PageBundleEntry[] {
		if (chunk.byteLength === 0) return [];
		this.chunks.push(chunk);
		this.bufferedBytes += chunk.byteLength;

		const entries: PageBundleEntry[] = [];
		while (this.bufferedBytes >= 4) {
			const frameLen = this.peekU32LE();
			if (this.bufferedBytes < 4 + frameLen) {
				break;
			}
			this.skip(4);
			const frameSlice = this.readSlice(frameLen);
			entries.push(decodePageBundleFrame(frameSlice, this.responseKey));
		}

		return entries;
	}

	get pendingBytes(): number {
		return this.bufferedBytes;
	}
}

function isReadableStream(src: unknown): src is ReadableStream<Uint8Array> {
	return (
		typeof src === 'object' &&
		src !== null &&
		typeof (src as ReadableStream<Uint8Array>).getReader === 'function'
	);
}

export interface DecodePageBundleStreamOptions {
	/** Retain decoded entries in the returned `entries` array (default true). */
	retainEntries?: boolean;
}

/**
 * Decode a Page Bundle v1 response stream, invoking `onEntry` as each frame arrives.
 */
export async function decodePageBundleStream(
	source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array,
	responseKey: Uint8Array,
	onEntry?: (entry: PageBundleEntry) => void | Promise<void>,
	options?: DecodePageBundleStreamOptions,
): Promise<PageBundleDecodeResult> {
	const retainEntries = options?.retainEntries !== false;
	const decoder = new PageBundleStreamDecoder(responseKey);
	const entries: PageBundleEntry[] = [];
	let htmlEntry: PageBundleEntry | null = null;
	let domSnapshotEntry: PageBundleEntry | null = null;
	let stateHydrateEntry: PageBundleEntry | null = null;
	let wasmHeapEntry: PageBundleEntry | null = null;
	const wsHandoffEntries: PageBundleEntry[] = [];
	let trailer: PageBundleTrailerStats | null = null;

	const emit = async (decoded: PageBundleEntry[]): Promise<void> => {
		for (const wireEntry of decoded) {
			const entry = await inflatePageBundleEntry(wireEntry);
			if (retainEntries) {
				entries.push(entry);
			}
			if (entry.entryType === PB_ENTRY_TYPE.HTML && !htmlEntry) {
				htmlEntry = entry;
			}
			if (entry.entryType === PB_ENTRY_TYPE.DOM_SNAPSHOT && !domSnapshotEntry) {
				domSnapshotEntry = entry;
			}
			if (
				entry.entryType === PB_ENTRY_TYPE.STATE_HYDRATE &&
				!stateHydrateEntry
			) {
				stateHydrateEntry = entry;
			}
			if (entry.entryType === PB_ENTRY_TYPE.WASM_HEAP && !wasmHeapEntry) {
				wasmHeapEntry = entry;
			}
			if (entry.entryType === PB_ENTRY_TYPE.WS_HANDOFF) {
				wsHandoffEntries.push(entry);
			}
			if (entry.entryType === PB_ENTRY_TYPE.TRAILER && entry.trailer) {
				trailer = entry.trailer;
			}
			if (onEntry) {
				await onEntry(entry);
			}
		}
	};

	if (source instanceof Uint8Array) {
		await emit(decoder.push(source));
	} else if (isReadableStream(source)) {
		const reader = source.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.byteLength > 0) {
					await emit(decoder.push(value));
				}
			}
		} finally {
			reader.releaseLock();
		}
	} else {
		for await (const chunk of source) {
			if (chunk && chunk.byteLength > 0) {
				await emit(decoder.push(chunk));
			}
		}
	}

	if (decoder.pendingBytes > 0) {
		throw new RangeError(
			`Trailing ${decoder.pendingBytes} incomplete bytes in page bundle stream`,
		);
	}

	return {
		entries,
		htmlEntry,
		domSnapshotEntry,
		stateHydrateEntry,
		wasmHeapEntry,
		wsHandoffEntries,
		trailer,
	};
}

const WS_HANDOFF_TOKEN_RE = /^[0-9a-f]{32}$/;

function fastNormalizeWsHandoffUrl(raw: string): string | null {
	const len = raw.length;
	let hostStart = 0;
	if (len > 7 && raw.charCodeAt(0) === 119 && raw.charCodeAt(1) === 115) {
		if (
			raw.charCodeAt(2) === 115 &&
			raw.charCodeAt(3) === 58 &&
			raw.charCodeAt(4) === 47 &&
			raw.charCodeAt(5) === 47
		) {
			hostStart = 6;
		} else if (
			raw.charCodeAt(2) === 58 &&
			raw.charCodeAt(3) === 47 &&
			raw.charCodeAt(4) === 47
		) {
			hostStart = 5;
		}
	}
	if (!hostStart) return null;

	let i = hostStart;
	let lastDot = hostStart - 1;
	let labelStart = hostStart;
	while (i < len) {
		const c = raw.charCodeAt(i);
		if (c === 47) break;
		if (c === 46) {
			if (i === labelStart || raw.charCodeAt(i - 1) === 45) return null;
			lastDot = i;
			labelStart = i + 1;
		} else if (c === 45) {
			if (i === labelStart) return null;
			if (
				i === labelStart + 2 &&
				raw.charCodeAt(i - 2) === 120 &&
				raw.charCodeAt(i - 1) === 110 &&
				i + 1 < len &&
				raw.charCodeAt(i + 1) === 45
			) {
				return null;
			}
		} else if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) {
			return null;
		}
		i++;
	}
	if (
		i >= len ||
		i <= hostStart ||
		lastDot <= hostStart ||
		lastDot + 1 >= i ||
		raw.charCodeAt(i - 1) === 45
	) {
		return null;
	}
	const tld0 = raw.charCodeAt(lastDot + 1);
	if (tld0 < 97 || tld0 > 122) return null;

	let inQuery = false;
	for (let j = i; j < len; j++) {
		const c = raw.charCodeAt(j);
		if (c === 35) return raw.slice(0, j);
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 37 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 96 ||
			c === 123 ||
			c === 125
		) {
			return null;
		}
		if (c === 63) {
			inQuery = true;
			continue;
		}
		if (!inQuery && c === 46 && raw.charCodeAt(j - 1) === 47) {
			const next = j + 1 < len ? raw.charCodeAt(j + 1) : 0;
			if (next === 0 || next === 47 || next === 63 || next === 35) return null;
			if (next === 46) {
				const next2 = j + 2 < len ? raw.charCodeAt(j + 2) : 0;
				if (next2 === 0 || next2 === 47 || next2 === 63 || next2 === 35) {
					return null;
				}
			}
		}
	}
	return raw;
}

/** Normalize a WebSocket URL for handoff lookup (lowercase scheme/host, strip hash). */
export function normalizeWsHandoffUrl(raw: string): string | null {
	const fast = fastNormalizeWsHandoffUrl(raw);
	if (fast !== null) return fast;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
			return null;
		}
		parsed.hash = '';
		return parsed.href;
	} catch {
		return null;
	}
}

export function encodeWsHandoffPayload(payload: WsHandoffPayload): Uint8Array {
	return textEncoder.encode(JSON.stringify(payload));
}

export function decodeWsHandoffPayload(bytes: Uint8Array): WsHandoffPayload {
	const parsed = JSON.parse(textDecoder.decode(bytes)) as Record<
		string,
		unknown
	>;
	if (!parsed || typeof parsed !== 'object') {
		throw new RangeError('Invalid WS handoff payload');
	}
	const token = typeof parsed.token === 'string' ? parsed.token : '';
	if (!WS_HANDOFF_TOKEN_RE.test(token)) {
		throw new RangeError('Invalid WS handoff token');
	}
	const url = typeof parsed.url === 'string' ? parsed.url : '';
	if (!normalizeWsHandoffUrl(url)) {
		throw new RangeError('Invalid WS handoff url');
	}
	const origin = typeof parsed.origin === 'string' ? parsed.origin : '';
	const protocol = typeof parsed.protocol === 'string' ? parsed.protocol : '';
	const rawTtl = Number(parsed.ttlMs);
	const ttlMs =
		Number.isFinite(rawTtl) && rawTtl > 0 ? Math.min(rawTtl, 120_000) : 30_000;
	const bufferedFrames: WsHandoffFrame[] = [];
	if (Array.isArray(parsed.bufferedFrames)) {
		for (const item of parsed.bufferedFrames) {
			if (!item || typeof item !== 'object') continue;
			const rec = item as Record<string, unknown>;
			const opcode = Number(rec.opcode);
			if (!Number.isInteger(opcode)) continue;
			const frame: WsHandoffFrame = { opcode };
			if (typeof rec.data === 'string') frame.data = rec.data;
			if (rec.encoding === 'base64') frame.encoding = 'base64';
			if (typeof rec.code === 'number') frame.code = rec.code;
			if (typeof rec.reason === 'string') frame.reason = rec.reason;
			bufferedFrames.push(frame);
		}
	}
	return { token, url, origin, protocol, bufferedFrames, ttlMs };
}

/**
 * LRU manifest tracking up to 2048 cached subresource URL hashes for 1-RTT cache skipping.
 */
export class ClientCacheManifest {
	readonly maxEntries: number;
	private readonly entries = new Map<bigint, CachedManifestRecord>();

	constructor(maxEntries = 2048) {
		if (maxEntries < 1) {
			throw new RangeError('maxEntries must be >= 1');
		}
		this.maxEntries = maxEntries;
	}

	get size(): number {
		return this.entries.size;
	}

	private toHash(urlOrHash: string | bigint): bigint {
		return typeof urlOrHash === 'string'
			? fnv1a64UrlHash(urlOrHash)
			: urlOrHash & U64_MASK;
	}

	has(urlOrHash: string | bigint): boolean {
		return this.entries.has(this.toHash(urlOrHash));
	}

	get(urlOrHash: string | bigint): CachedManifestRecord | undefined {
		const hash = this.toHash(urlOrHash);
		const rec = this.entries.get(hash);
		if (!rec) return undefined;
		// Refresh LRU recency
		this.entries.delete(hash);
		rec.updatedAt = Date.now();
		this.entries.set(hash, rec);
		return rec;
	}

	add(
		url: string,
		meta?: { entryType?: number; contentType?: string },
	): bigint {
		const hash = fnv1a64UrlHash(url);
		this.addHash(hash, {
			url,
			entryType: meta?.entryType,
			contentType: meta?.contentType,
		});
		return hash;
	}

	addHash(
		hash: bigint,
		meta?: { url?: string; entryType?: number; contentType?: string },
	): void {
		const key = hash & U64_MASK;
		if (this.entries.has(key)) {
			this.entries.delete(key);
		} else if (this.entries.size >= this.maxEntries) {
			let drop = Math.max(1, this.maxEntries >> 3);
			for (const oldest of this.entries.keys()) {
				this.entries.delete(oldest);
				if (--drop <= 0) break;
			}
		}
		this.entries.set(key, {
			hash: key,
			url: meta?.url,
			entryType: meta?.entryType,
			contentType: meta?.contentType,
			updatedAt: Date.now(),
		});
	}

	touch(urlOrHash: string | bigint): boolean {
		return this.get(urlOrHash) !== undefined;
	}

	delete(urlOrHash: string | bigint): boolean {
		return this.entries.delete(this.toHash(urlOrHash));
	}

	clear(): void {
		this.entries.clear();
	}

	/**
	 * Return cached URL hashes ordered from most-recently-used to least-recently-used.
	 */
	getHashes(limit = this.maxEntries): bigint[] {
		const size = this.entries.size;
		if (size === 0 || limit <= 0) return [];
		const take = limit < size ? limit : size;
		const skip = size - take;
		const out: bigint[] = new Array(take);
		let skipped = 0;
		let idx = take - 1;
		for (const k of this.entries.keys()) {
			if (skipped < skip) {
				skipped++;
				continue;
			}
			out[idx--] = k;
		}
		return out;
	}
}

export interface BrowserIdentityInput {
	userAgent?: string;
	acceptLanguage?: string;
	secChUa?: string;
	secChUaMobile?: string;
	secChUaPlatform?: string;
	colorScheme?: 'dark' | 'light';
	viewportWidth?: number;
	viewportHeight?: number;
	dpr?: number;
	screenWidth?: number;
	screenHeight?: number;
	includeInternalViewport?: boolean;
}

function clampInt(
	val: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	const n = typeof val === 'number' ? val : Number(val);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, Math.round(n)));
}

function deriveClientHintsFromUa(ua: string): {
	secChUa?: string;
	secChUaMobile?: string;
	secChUaPlatform?: string;
} {
	if (!ua) return {};
	const mobile = /\bMobile\b|\bAndroid\b/i.test(ua) ? '?1' : '?0';
	let platform: string | undefined;
	if (/Windows NT/i.test(ua)) platform = '"Windows"';
	else if (/Android/i.test(ua)) platform = '"Android"';
	else if (/CrOS/i.test(ua)) platform = '"Chrome OS"';
	else if (/iPhone|iPad|iPod/i.test(ua)) platform = '"iOS"';
	else if (/Mac OS X|Macintosh/i.test(ua)) platform = '"macOS"';
	else if (/Linux|X11/i.test(ua)) platform = '"Linux"';

	const edg = /\bEdg\/(\d+)/.exec(ua);
	const chrome = /\b(?:Chrome|CriOS)\/(\d+)/.exec(ua);
	let secChUa: string | undefined;
	if (edg) {
		const v = edg[1];
		secChUa = `"Microsoft Edge";v="${v}", "Chromium";v="${v}", "Not?A_Brand";v="99"`;
	} else if (chrome && !/\bOPR\/|\bSamsungBrowser\//.test(ua)) {
		const v = chrome[1];
		secChUa = `"Chromium";v="${v}", "Google Chrome";v="${v}", "Not?A_Brand";v="99"`;
	}
	return { secChUa, secChUaMobile: mobile, secChUaPlatform: platform };
}

/**
 * Build upstream-faithful browser identity, Client Hints, and viewport headers
 * from explicit overrides or the active Window/Worker/ServiceWorker navigator/screen.
 */
export function buildBrowserIdentityHeaders(
	opts: BrowserIdentityInput = {},
): Array<[string, string]> {
	const g = globalThis as unknown as {
		navigator?: {
			userAgent?: string;
			language?: string;
			languages?: readonly string[];
			userAgentData?: {
				brands?: ReadonlyArray<{ brand: string; version: string }>;
				mobile?: boolean;
				platform?: string;
			};
		};
		screen?: { width?: number; height?: number };
		innerWidth?: number;
		innerHeight?: number;
		devicePixelRatio?: number;
		matchMedia?: (query: string) => { matches: boolean };
	};
	const nav = g.navigator;
	const rawNavUa =
		typeof nav?.userAgent === 'string' && !nav.userAgent.startsWith('Node.js')
			? nav.userAgent
			: '';
	const userAgent = (opts.userAgent ?? rawNavUa).trim();

	let acceptLanguage = opts.acceptLanguage?.trim() || '';
	if (!acceptLanguage && nav) {
		const langs = Array.isArray(nav.languages) ? nav.languages : [];
		if (langs.length > 0) {
			const limit = Math.min(langs.length, 6);
			let acc = langs[0];
			for (let idx = 1; idx < limit; idx++) {
				acc += `,${langs[idx]};q=${Math.max(0.1, 1 - idx * 0.1).toFixed(1)}`;
			}
			acceptLanguage = acc;
		} else if (typeof nav.language === 'string' && nav.language) {
			acceptLanguage = nav.language;
		}
	}

	const derived = deriveClientHintsFromUa(userAgent);
	const uad = nav?.userAgentData;
	let secChUa = opts.secChUa?.trim() || '';
	const stripQuotes = (s: string): string => {
		let idx = s.indexOf('"');
		if (idx === -1) return s;
		let out = '';
		let last = 0;
		while (idx !== -1) {
			out += s.slice(last, idx);
			last = idx + 1;
			idx = s.indexOf('"', last);
		}
		return out + s.slice(last);
	};
	if (!secChUa && Array.isArray(uad?.brands) && uad.brands.length > 0) {
		const brands = uad.brands;
		let out = '';
		for (let i = 0; i < brands.length; i++) {
			const b = brands[i];
			const brand = stripQuotes(b.brand);
			const version = stripQuotes(b.version);
			const part = `"${brand}";v="${version}"`;
			out = i === 0 ? part : `${out}, ${part}`;
		}
		secChUa = out;
	}
	if (!secChUa && derived.secChUa) secChUa = derived.secChUa;

	const secChUaMobile =
		opts.secChUaMobile?.trim() ||
		(typeof uad?.mobile === 'boolean'
			? uad.mobile
				? '?1'
				: '?0'
			: undefined) ||
		derived.secChUaMobile;

	const secChUaPlatform =
		opts.secChUaPlatform?.trim() ||
		(typeof uad?.platform === 'string' && uad.platform
			? `"${stripQuotes(uad.platform)}"`
			: undefined) ||
		derived.secChUaPlatform;

	const fallbackVw =
		clampInt(g.innerWidth, 0, 100, 16384) ||
		clampInt(g.screen?.width, 1280, 100, 16384);
	const fallbackVh =
		clampInt(g.innerHeight, 0, 100, 16384) ||
		clampInt(g.screen?.height, 720, 100, 16384);
	const vw = clampInt(opts.viewportWidth, fallbackVw, 100, 16384);
	const vh = clampInt(opts.viewportHeight, fallbackVh, 100, 16384);
	const rawSw = opts.screenWidth ?? g.screen?.width;
	const rawSh = opts.screenHeight ?? g.screen?.height;
	const hasExplicitScreen =
		rawSw !== undefined &&
		rawSh !== undefined &&
		Number.isFinite(Number(rawSw)) &&
		Number.isFinite(Number(rawSh));
	const sw = hasExplicitScreen ? clampInt(rawSw, vw, 100, 16384) : undefined;
	const sh = hasExplicitScreen ? clampInt(rawSh, vh, 100, 16384) : undefined;
	const rawDpr = opts.dpr ?? g.devicePixelRatio ?? 1;
	const dpr =
		typeof rawDpr === 'number' &&
		Number.isFinite(rawDpr) &&
		rawDpr > 0 &&
		rawDpr <= 8
			? rawDpr
			: 1;
	const dprText = Number.isInteger(dpr) ? String(dpr) : dpr.toFixed(2);

	let colorScheme = opts.colorScheme;
	if (!colorScheme && typeof g.matchMedia === 'function') {
		try {
			colorScheme = g.matchMedia('(prefers-color-scheme: dark)').matches
				? 'dark'
				: 'light';
		} catch {
			// ignore matchMedia errors
		}
	}

	const headers: Array<[string, string]> = [];
	if (userAgent) headers.push(['User-Agent', userAgent]);
	if (acceptLanguage) headers.push(['Accept-Language', acceptLanguage]);
	if (secChUa) headers.push(['Sec-CH-UA', secChUa]);
	if (secChUaMobile) headers.push(['Sec-CH-UA-Mobile', secChUaMobile]);
	if (secChUaPlatform) headers.push(['Sec-CH-UA-Platform', secChUaPlatform]);
	if (colorScheme) headers.push(['Sec-CH-Prefers-Color-Scheme', colorScheme]);
	headers.push(['Sec-CH-Viewport-Width', String(vw)]);
	headers.push(['Sec-CH-Viewport-Height', String(vh)]);
	headers.push(['Sec-CH-DPR', dprText]);
	if (opts.includeInternalViewport !== false) {
		const screenPart =
			sw !== undefined && sh !== undefined ? `;sw=${sw};sh=${sh}` : '';
		headers.push([
			'x-stomp-viewport',
			`${vw}x${vh};dpr=${dprText}${screenPart}`,
		]);
	}
	return headers;
}
