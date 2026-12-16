/**
 * Browser-side STomp Page Bundle v1 client (`EdgeBundleClient`).
 *
 * Matches the locked Page Bundle v1 little-endian XOR-obfuscated binary wire format
 * implemented by `rust/stomp-edge` (`libstomp_edge.so`) and `holyWisp`.
 */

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
	TRAILER: 0xff,
} as const;

export type PageBundleEntryType =
	(typeof PB_ENTRY_TYPE)[keyof typeof PB_ENTRY_TYPE];

export const PB_ENCODING_RAW = 0;

const FNV1A_64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const U64_MASK = 0xffffffffffffffffn;

const textEncoder = new TextEncoder();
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

export interface PageBundleDecodeResult {
	entries: PageBundleEntry[];
	htmlEntry: PageBundleEntry | null;
	trailer: PageBundleTrailerStats | null;
}

export interface CachedManifestRecord {
	hash: bigint;
	url?: string;
	entryType?: number;
	contentType?: string;
	updatedAt: number;
}

export interface PreloadedResourceCacheLike {
	set(
		url: string,
		entry: {
			status: number;
			url: string;
			contentType: string;
			headers: Array<[string, string]>;
			body: Uint8Array;
			entryType: number;
		},
	): void;
}

export interface WispPageBundleStreamOptions {
	streamType: number;
	extType: number;
	signal?: AbortSignal;
}

export interface WispPageBundleTransport {
	openPageBundleStream(
		requestBytes: Uint8Array,
		options: WispPageBundleStreamOptions,
	):
		| Promise<
				ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array
		  >
		| ReadableStream<Uint8Array>
		| AsyncIterable<Uint8Array>
		| Uint8Array;
}

export interface EdgeBundleClientOptions {
	/** HTTP/3 POST endpoint (defaults to `/_pb`; `/stomp/pb` is also supported). */
	endpoint?: string;
	fetchImpl?: typeof fetch;
	wispTransport?: WispPageBundleTransport;
	cacheManifest?: ClientCacheManifest;
	defaultFlags?: number;
	preloadedCache?: PreloadedResourceCacheLike;
}

/**
 * Standard FNV-1a 64-bit hash over UTF-8 bytes of `url`.
 * Bit-exact with Rust `stomp_edge::wire::fnv1a_64_url`.
 */
export function fnv1a64UrlHash(url: string): bigint {
	const bytes = textEncoder.encode(url);
	let hash = FNV1A_64_OFFSET_BASIS;
	for (let i = 0; i < bytes.length; i++) {
		hash ^= BigInt(bytes[i]);
		hash = (hash * FNV1A_64_PRIME) & U64_MASK;
	}
	return hash;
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

export function xorMaskInPlace(
	data: Uint8Array,
	key: Uint8Array,
	startOffset = 0,
): void {
	for (let i = 0; i < data.length; i++) {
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
		return headers.map(([k, v]) => [String(k), String(v)]);
	}
	return Object.entries(headers).map(([k, v]) => [k, String(v)]);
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

	const urlBytes = textEncoder.encode(req.url);
	if (urlBytes.length === 0 || urlBytes.length > 8192) {
		throw new RangeError(`Invalid URL byte length: ${urlBytes.length}`);
	}

	const methodBytes = textEncoder.encode(req.method ?? 'GET');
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
		const kb = textEncoder.encode(k);
		const vb = textEncoder.encode(v);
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
			? new Uint8Array(0)
			: typeof req.body === 'string'
				? textEncoder.encode(req.body)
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

export function decodeTrailerPayload(
	bytes: Uint8Array,
): PageBundleTrailerStats {
	if (bytes.byteLength < 8) {
		throw new RangeError('Truncated page bundle trailer payload');
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return {
		totalEntries: view.getUint16(0, true),
		edgeElapsedMs: view.getUint32(2, true),
		skippedCached: view.getUint16(6, true),
	};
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
	const headers: Array<[string, string]> = [];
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
		headers.push([k, v]);
	}

	ensure(4);
	const payloadLen = view.getUint32(pos, true);
	pos += 4;
	ensure(payloadLen);
	const payload = raw.slice(pos, pos + payloadLen);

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

/**
 * Incremental streaming decoder for concatenated `u32 frame_len + masked_frame` chunks.
 */
export class PageBundleStreamDecoder {
	private readonly responseKey: Uint8Array;
	private pending: Uint8Array = new Uint8Array(0);

	constructor(responseKey: Uint8Array) {
		if (responseKey.length !== PB_KEY_LEN) {
			throw new RangeError(
				`Expected ${PB_KEY_LEN}-byte response key, got ${responseKey.length}`,
			);
		}
		this.responseKey = new Uint8Array(responseKey);
	}

	push(chunk: Uint8Array): PageBundleEntry[] {
		if (chunk.byteLength === 0) return [];
		let buf: Uint8Array;
		if (this.pending.byteLength === 0) {
			buf = chunk;
		} else {
			buf = new Uint8Array(this.pending.byteLength + chunk.byteLength);
			buf.set(this.pending, 0);
			buf.set(chunk, this.pending.byteLength);
		}

		const entries: PageBundleEntry[] = [];
		let offset = 0;

		while (offset + 4 <= buf.byteLength) {
			const view = new DataView(buf.buffer, buf.byteOffset + offset, 4);
			const frameLen = view.getUint32(0, true);
			if (offset + 4 + frameLen > buf.byteLength) {
				break;
			}
			const frameSlice = buf.subarray(offset + 4, offset + 4 + frameLen);
			entries.push(decodePageBundleFrame(frameSlice, this.responseKey));
			offset += 4 + frameLen;
		}

		if (offset < buf.byteLength) {
			this.pending = buf.slice(offset);
		} else {
			this.pending = new Uint8Array(0);
		}

		return entries;
	}

	get pendingBytes(): number {
		return this.pending.byteLength;
	}
}

function isReadableStream(src: unknown): src is ReadableStream<Uint8Array> {
	return (
		typeof src === 'object' &&
		src !== null &&
		typeof (src as ReadableStream<Uint8Array>).getReader === 'function'
	);
}

/**
 * Decode a Page Bundle v1 response stream, invoking `onEntry` as each frame arrives.
 */
export async function decodePageBundleStream(
	source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array,
	responseKey: Uint8Array,
	onEntry?: (entry: PageBundleEntry) => void | Promise<void>,
): Promise<PageBundleDecodeResult> {
	const decoder = new PageBundleStreamDecoder(responseKey);
	const entries: PageBundleEntry[] = [];
	let htmlEntry: PageBundleEntry | null = null;
	let trailer: PageBundleTrailerStats | null = null;

	const emit = async (decoded: PageBundleEntry[]): Promise<void> => {
		for (const entry of decoded) {
			entries.push(entry);
			if (entry.entryType === PB_ENTRY_TYPE.HTML && !htmlEntry) {
				htmlEntry = entry;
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

	return { entries, htmlEntry, trailer };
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
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) {
				this.entries.delete(oldest);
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
		const all = Array.from(this.entries.keys());
		all.reverse();
		return limit < all.length ? all.slice(0, limit) : all;
	}
}

/**
 * Browser-side STomp 1-RTT Page Bundle client supporting both obscured HTTP/3 POST
 * (`/_pb`, `/stomp/pb`) and Wisp `0x05`/`0xE7` stream transports.
 */
export class EdgeBundleClient {
	readonly endpoint: string;
	readonly cacheManifest: ClientCacheManifest;
	private readonly fetchImpl: typeof fetch;
	private readonly wispTransport?: WispPageBundleTransport;
	private readonly defaultFlags: number;
	private readonly preloadedCache?: PreloadedResourceCacheLike;

	constructor(options: EdgeBundleClientOptions = {}) {
		this.endpoint = options.endpoint ?? PB_DEFAULT_ENDPOINT;
		this.cacheManifest = options.cacheManifest ?? new ClientCacheManifest(2048);
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.wispTransport = options.wispTransport;
		this.defaultFlags = options.defaultFlags ?? PB_DEFAULT_FLAGS;
		this.preloadedCache = options.preloadedCache;
	}

	async fetchBundle(
		request: PageBundleRequestInput,
		onEntry?: (entry: PageBundleEntry) => void | Promise<void>,
	): Promise<PageBundleDecodeResult> {
		const mergedHashes: bigint[] = [];
		const seen = new Set<bigint>();
		if (request.cacheHashes) {
			for (const h of request.cacheHashes) {
				const masked = h & U64_MASK;
				if (!seen.has(masked)) {
					seen.add(masked);
					mergedHashes.push(masked);
				}
			}
		}
		if (!request.bypassCacheManifest) {
			for (const h of this.cacheManifest.getHashes()) {
				if (!seen.has(h) && mergedHashes.length < 4096) {
					seen.add(h);
					mergedHashes.push(h);
				}
			}
		}

		const encoded = encodePageBundleRequest({
			...request,
			flags: request.flags ?? this.defaultFlags,
			cacheHashes: mergedHashes,
		});

		const useWisp =
			request.transport === 'wisp' ||
			(request.transport === undefined && this.wispTransport !== undefined);

		let streamSource:
			ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array;

		if (useWisp) {
			if (!this.wispTransport) {
				throw new Error('Wisp transport requested but not configured');
			}
			streamSource = await this.wispTransport.openPageBundleStream(
				encoded.bytes,
				{
					streamType: PB_WISP_STREAM_TYPE,
					extType: PB_WISP_EXT_TYPE,
					signal: request.signal,
				},
			);
		} else {
			const endpoint = request.endpoint ?? this.endpoint;
			const response = await this.fetchImpl(endpoint, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/octet-stream',
				},
				body: encoded.bytes as unknown as BodyInit,
				signal: request.signal,
			});
			if (!response.ok) {
				throw new Error(`Edge bundle HTTP ${response.status} from ${endpoint}`);
			}
			if (response.body) {
				streamSource = response.body;
			} else {
				streamSource = new Uint8Array(await response.arrayBuffer());
			}
		}

		return decodePageBundleStream(
			streamSource,
			encoded.responseKey,
			async (entry) => {
				if (entry.entryType === PB_ENTRY_TYPE.CACHE_HIT_ACK) {
					this.cacheManifest.touch(entry.urlHash);
				} else if (
					entry.entryType === PB_ENTRY_TYPE.CSS ||
					entry.entryType === PB_ENTRY_TYPE.JS ||
					entry.entryType === PB_ENTRY_TYPE.FONT ||
					entry.entryType === PB_ENTRY_TYPE.ICON
				) {
					if (entry.status >= 200 && entry.status < 400) {
						this.cacheManifest.addHash(entry.urlHash, {
							url: entry.finalUrl,
							entryType: entry.entryType,
							contentType: entry.contentType,
						});
						if (this.preloadedCache && entry.finalUrl) {
							this.preloadedCache.set(entry.finalUrl, {
								status: entry.status,
								url: entry.finalUrl,
								contentType: entry.contentType,
								headers: entry.headers,
								body: entry.payload,
								entryType: entry.entryType,
							});
						}
					}
				}
				if (onEntry) {
					await onEntry(entry);
				}
			},
		);
	}
}
